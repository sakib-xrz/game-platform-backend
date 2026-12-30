import { OutboxStatus } from '@/generated/prisma/client';
import config from '@/config';
import prisma from '@/lib/prisma';
import { getSocketServer } from '@/infrastructure/socket/socket';
import { logger } from '@/utils/logger';

let timer: NodeJS.Timeout | null = null;
let running = false;
const worker_id = `outbox-${process.pid}`;
/** Events claimed and published per round trip set. */
const BATCH_SIZE = 200;
/** Full batches drained back to back before yielding to the next tick. */
const MAX_PASSES_PER_TICK = 10;

const processBatch = async (): Promise<void> => {
  if (running) return;
  running = true;
  try {
    await prisma.outboxEvent.updateMany({
      where: {
        status: OutboxStatus.processing,
        locked_at: { lt: new Date(Date.now() - 30_000) },
      },
      data: { status: OutboxStatus.pending, locked_at: null, locked_by: null },
    });

    // Publish in batches: claim, emit in creation order, then mark published
    // with one query each. Doing two remote-DB round trips per event could
    // not keep up with bot bet bursts and delayed every socket event (round
    // drawing/result, bets, wallet) by seconds. Event content, order and the
    // retry policy are unchanged.
    for (let pass = 0; pass < MAX_PASSES_PER_TICK; pass += 1) {
      const candidates = await prisma.outboxEvent.findMany({
        where: { status: OutboxStatus.pending, available_at: { lte: new Date() } },
        orderBy: { created_at: 'asc' },
        take: BATCH_SIZE,
        select: { id: true },
      });
      if (!candidates.length) break;

      const claim_token = `${worker_id}:${Date.now()}:${pass}`;
      await prisma.outboxEvent.updateMany({
        where: { id: { in: candidates.map((event) => event.id) }, status: OutboxStatus.pending },
        data: { status: OutboxStatus.processing, locked_at: new Date(), locked_by: claim_token, attempt_count: { increment: 1 } },
      });
      const events = await prisma.outboxEvent.findMany({
        where: { locked_by: claim_token, status: OutboxStatus.processing },
        orderBy: { created_at: 'asc' },
      });

      const published_ids: string[] = [];
      for (const event of events) {
        try {
          const io = getSocketServer();
          if (event.socket_room) io.to(event.socket_room).emit(event.event_type, { event_id: event.id, ...(event.payload as object) });
          else io.emit(event.event_type, { event_id: event.id, ...(event.payload as object) });
          published_ids.push(event.id);
        } catch (error) {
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

      if (published_ids.length) {
        await prisma.outboxEvent.updateMany({
          where: { id: { in: published_ids }, locked_by: claim_token },
          data: { status: OutboxStatus.published, published_at: new Date(), locked_at: null, locked_by: null, last_error: null },
        });
      }

      if (candidates.length < BATCH_SIZE) break;
    }
  } catch (error) {
    logger.error('outbox_worker_failed', { error });
  } finally {
    running = false;
  }
};

export const startOutboxWorker = (): void => {
  timer = setInterval(() => void processBatch(), config.outbox_poll_ms);
  void processBatch();
};

export const stopOutboxWorker = (): void => {
  if (timer) clearInterval(timer);
  timer = null;
};
