import { randomUUID } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';

const tables = {
  greedy: Prisma.sql`greedy_bets`,
  greedy_classic: Prisma.sql`greedy_classic_bets`,
  lucky_77: Prisma.sql`lucky_77_bets`,
};

// The transaction holds the player's lock. Sibling reads of a data-modifying
// CTE see the prior rows only, so include the returned insert exactly once.
export async function insertWheelBet(
  tx: Prisma.TransactionClient,
  game: keyof typeof tables,
  bet: {
    id: string; game_id: string; round_id: string; user_id: string;
    wallet_id: string | null; option_version_id: string; amount: bigint;
    payout_numerator: bigint; payout_denominator: bigint;
    client_request_id: string; wallet_debit_ledger_id: string | null;
  },
) {
  const table = tables[game];
  const [result] = await tx.$queryRaw<Array<{
    id: string; accepted_at: Date; total_amount: string; bet_count: number;
    first_bet_at: Date; last_bet_at: Date;
  }>>(Prisma.sql`
    /* bet-write */ WITH inserted AS (
      INSERT INTO ${table} (id, game_id, round_id, user_id, wallet_id, option_version_id,
        amount, payout_numerator, payout_denominator, client_request_id, wallet_debit_ledger_id)
      VALUES (${bet.id}, ${bet.game_id}, ${bet.round_id}, ${bet.user_id}, ${bet.wallet_id},
        ${bet.option_version_id}, ${bet.amount}, ${bet.payout_numerator}, ${bet.payout_denominator},
        ${bet.client_request_id}, ${bet.wallet_debit_ledger_id})
      RETURNING id, amount, accepted_at
    )
    SELECT i.id, i.accepted_at, (i.amount + COALESCE(p.total, 0))::text AS total_amount,
           (p.n + 1)::int AS bet_count, LEAST(i.accepted_at, p.first_at) AS first_bet_at,
           GREATEST(i.accepted_at, p.last_at) AS last_bet_at
    FROM inserted i CROSS JOIN (
      SELECT SUM(amount) AS total, COUNT(*) AS n, MIN(accepted_at) AS first_at, MAX(accepted_at) AS last_at
      FROM ${table}
      WHERE round_id = ${bet.round_id} AND user_id = ${bet.user_id}
        AND option_version_id = ${bet.option_version_id}
    ) p
  `);
  if (!result) throw new Error('Accepted bet aggregate is unavailable');
  return result;
}

// The receipt and every event must commit together, including under retries.
export async function finishBet(
  tx: Prisma.TransactionClient,
  requestId: string,
  response: Prisma.InputJsonValue,
  events: Prisma.OutboxEventCreateManyInput[],
) {
  const rows = events.map(event => ({ ...event, id: randomUUID() }));
  const written = await tx.$executeRaw(Prisma.sql`
    /* bet-write */ WITH receipt AS (
      UPDATE idempotency_records SET status = 'completed', http_status = 201,
        response_body = ${JSON.stringify(response)}::jsonb, updated_at = statement_timestamp()
      WHERE id = ${requestId} AND status = 'processing' RETURNING id
    )
    INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, socket_room, payload)
    SELECT e.id, e.aggregate_type, e.aggregate_id, e.event_type, e.socket_room, e.payload
    FROM receipt CROSS JOIN jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS e(
      id text, aggregate_type text, aggregate_id text, event_type text, socket_room text, payload jsonb
    )
  `);
  if (written !== rows.length) throw new Error('Incomplete bet receipt or outbox');
}
