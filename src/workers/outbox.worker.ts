import { OutboxStatus } from '@/generated/prisma/client';
import config from '@/config';
import prisma from '@/lib/prisma';
import { getSocketServer } from '@/infrastructure/socket/socket';
import { logger } from '@/utils/logger';

let timer: NodeJS.Timeout | null = null;
let running = false;
let requested = false;
let scheduled: NodeJS.Immediate | undefined;

// Only signal from a successful HTTP bet, after its transaction has committed.
// One wake-up per burst. Keep the poll for worker events and crash recovery.
export const wakeOutbox = (): void => {
  if (!timer) return;
  if (running) {
    requested = true;
    return;
  }
  if (scheduled) return;
  scheduled = setImmediate(() => {
    scheduled = undefined;
    if (timer) void processBatch();
  });
};
const worker_id = `outbox-${process.pid}`;
/** Events claimed and published per round trip set. */
const BATCH_SIZE = 200;
/** Full batches drained back to back before yielding to the next tick. */
const MAX_PASSES_PER_TICK = 10;
/** How often stale claims (a worker died mid-batch) are released. */
const RECLAIM_EVERY_MS = 5_000;
let last_reclaim_ms = 0;

type ClaimedEvent = {
  id: string;
  event_type: string;
  socket_room: string | null;
  payload: unknown;
  attempt_count: number;
  created_at: Date;
};

// Only public table updates can be grouped. Keep each private wallet or
// acceptance message separate, and flush before round transitions.
export function groupPublicBets(events: ClaimedEvent[]): ClaimedEvent[][] {
  const groups: ClaimedEvent[][] = [];
  const pending = new Map<string, ClaimedEvent[]>();
  const flush = () => {
    groups.push(...pending.values());
    pending.clear();
  };
  for (const event of events) {
    const room = event.socket_room;
    if (room?.startsWith('game:') &&
        event.event_type === room.slice(5).replaceAll('-', '_') + '.bet.placed') {
      const group = pending.get(room) ?? [];
      group.push(event);
      pending.set(room, group);
    } else {
      if (!room?.startsWith('user:')) flush();
      groups.push([event]);
    }
  }
  flush();
  return groups;
}

// The table's round, option and schema often repeat hundreds of times.
// Keep the original array for mixed schemas during rolling upgrades.
export function packPublicBets(messages: Record<string, unknown>[]) {
  if (messages.length < 2) return messages;
  const first = messages[0]!;
  const keys = Object.keys(first);
  if (!messages.every(row => Object.keys(row).length === keys.length
    && keys.every(key => Object.hasOwn(row, key)))) return messages;
  const shared = keys.filter(key => messages.every(row => row[key] === first[key]));
  const fields = keys.filter(key => !shared.includes(key));
  return {
    common: Object.fromEntries(shared.map(key => [key, first[key]])),
    fields,
    rows: messages.map(row => fields.map(key => row[key])),
  };
}

function publish(group: ClaimedEvent[]) {
  const io = getSocketServer();
  const event = group[0]!;
  const room = event.socket_room;
  const messages = group.map(item => ({ event_id: item.id, ...(item.payload as object) }));
  if (room && group.length > 1) {
    const batchRoom = room + ':batch';
    io.to(batchRoom).emit(event.event_type + '.batch', messages);
    const compactRoom = room + ':compact';
    io.to(compactRoom).emit(event.event_type + '.batch', packPublicBets(messages));
    const legacy = io.to(room).except([batchRoom, compactRoom]);
    for (const message of messages) legacy.emit(event.event_type, message);
  } else if (room) io.to(room).emit(event.event_type, messages[0]);
  else io.emit(event.event_type, messages[0]);
}

const processBatch = async (): Promise<void> => {
  if (running) return;
  running = true;
  try {
    if (Date.now() - last_reclaim_ms >= RECLAIM_EVERY_MS) {
      last_reclaim_ms = Date.now();
      await prisma.outboxEvent.updateMany({
        where: {
          status: OutboxStatus.processing,
          locked_at: { lt: new Date(Date.now() - 30_000) },
        },
        data: { status: OutboxStatus.pending, locked_at: null, locked_by: null },
      });
    }

    // Publish in batches: claim, emit in creation order, then mark published
    // with one query each. Doing two remote-DB round trips per event could
    // not keep up with bot bet bursts and delayed every socket event (round
    // drawing/result, bets, wallet) by seconds. Event content, order and the
    // retry policy are unchanged.
    for (let pass = 0; pass < MAX_PASSES_PER_TICK; pass += 1) {
      // One round trip: pick the oldest due events (skipping rows another
      // worker holds) and claim them. The row lock and CTID lookup must
      // stay in the same statement. This avoids a second primary key lookup
      // and expensive min/max estimates over removed historical event IDs.
      const claim_token = `${worker_id}:${Date.now()}:${pass}`;
      // Timestamps are stored as UTC wall time; use the database clock so the
      // driver's local time zone can never shift the comparison.
      const claimed = await prisma.$queryRaw<ClaimedEvent[]>`
        UPDATE "outbox_events"
        SET "status" = 'processing'::"outbox_status",
            "locked_at" = (NOW() AT TIME ZONE 'UTC'),
            "locked_by" = ${claim_token},
            "attempt_count" = "attempt_count" + 1
        WHERE ctid IN (
          SELECT ctid FROM "outbox_events"
          WHERE "status" = 'pending'::"outbox_status" AND "available_at" <= (NOW() AT TIME ZONE 'UTC')
          ORDER BY "created_at" ASC
          LIMIT ${BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING "id", "event_type", "socket_room", "payload", "attempt_count", "created_at"`;
      if (!claimed.length) break;
      const events = [...claimed].sort(
        (left, right) =>
          left.created_at.getTime() - right.created_at.getTime() ||
          (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      );

      const published_ids: string[] = [];
      for (const group of groupPublicBets(events)) {
        try {
          publish(group);
          published_ids.push(...group.map(event => event.id));
        } catch (error) {
          for (const event of group) {
            // attempt_count was already incremented by the claim.
            const previous_attempts = Math.max(0, event.attempt_count - 1);
            const delay_ms = Math.min(30000, 500 * 2 ** Math.min(previous_attempts, 6));
            const terminal = event.attempt_count >= 12;
            await prisma.outboxEvent.update({
              where: { id: event.id },
              data: {
                status: terminal ? OutboxStatus.failed : OutboxStatus.pending,
                available_at: new Date(Date.now() + delay_ms),
                locked_at: null,
                locked_by: null,
                last_error: error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000),
              },
            });
          }
        }
      }

      if (published_ids.length) {
        await prisma.outboxEvent.updateMany({
          where: { id: { in: published_ids }, locked_by: claim_token },
          data: { status: OutboxStatus.published, published_at: new Date(), locked_at: null, locked_by: null, last_error: null },
        });
      }

      if (claimed.length < BATCH_SIZE) break;
    }
  } catch (error) {
    logger.error('outbox_worker_failed', { error });
  } finally {
    running = false;
    if (requested) {
      requested = false;
      wakeOutbox();
    }
  }
};

export const startOutboxWorker = (): void => {
  timer = setInterval(() => void processBatch(), config.outbox_poll_ms);
  void processBatch();
};

export const stopOutboxWorker = (): void => {
  if (timer) clearInterval(timer);
  timer = null;
  requested = false;
  if (scheduled) clearImmediate(scheduled);
  scheduled = undefined;
};
