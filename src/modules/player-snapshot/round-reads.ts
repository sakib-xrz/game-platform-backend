import { Prisma, type GreedyRoundStatus } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { tables, type GameCode } from './snapshot-reads';

type Option = {
  id: string; code: string; name: string; image_url: string | null;
  display_order: number; is_enabled: boolean;
};
type PaidOption = Option & { payout_numerator: bigint; payout_denominator: bigint };
type Result = {
  id: string; round_id: string; algorithm_version: string;
  generated_at: Date; revealed_at: Date | null;
};
type SpecialResult = Result & {
  winning_option: PaidOption | null; special_type: string | null; special_option_ids: string[];
};
type SlotResult = Result & { winning_option: PaidOption; winning_slot_index: number };
type CardResult = Result & {
  winning_option: Option; config_version_id: string; entropy_digest: string;
  audit_hash: string; hands: Prisma.JsonValue; deal_attempt_count: number;
};
type Round = {
  id: string; round_number: bigint; status: GreedyRoundStatus;
  result_reveal_at: Date | null; closed_at: Date | null;
};
type Row = Round & Omit<Result, 'id' | 'round_id'> & Omit<PaidOption, 'id'> & {
  result_id: string; option_id: string | null; is_current: boolean;
  special_type: string | null; special_option_ids: string[]; winning_slot_index: number;
  config_version_id: string; entropy_digest: string; audit_hash: string;
  hands: Prisma.JsonValue; deal_attempt_count: number;
  bet_total: string; payout_total: string; recent_total: bigint;
};
type Page = { gameId: string; through: bigint; limit: number; skip: number };
type Batch<T, Extra = unknown> = {
  items: (Round & { result: T } & Extra)[];
  current: T | null;
  recentTotal: number;
};
type Totals = { total_bet_amount: string; total_payout_amount: string };

function resultOf(code: GameCode, row: Row) {
  const result = {
    id: row.result_id, round_id: row.id, algorithm_version: row.algorithm_version,
    generated_at: row.generated_at, revealed_at: row.revealed_at,
  };
  const option = row.option_id == null ? null : {
    id: row.option_id, code: row.code, name: row.name, image_url: row.image_url,
    display_order: row.display_order, is_enabled: row.is_enabled,
  };
  if (code === 'TEEN_PATTI') {
    if (!option) throw new Error('Missing Teen Patti winning option');
    return {
      ...result, winning_option: option, config_version_id: row.config_version_id,
      entropy_digest: row.entropy_digest, audit_hash: row.audit_hash,
      hands: row.hands, deal_attempt_count: row.deal_attempt_count,
    };
  }
  const winning_option = option && {
    ...option, payout_numerator: row.payout_numerator, payout_denominator: row.payout_denominator,
  };
  if (code === 'LUCKY_77') {
    if (!winning_option) throw new Error('Missing Lucky 77 winning option');
    return { ...result, winning_option, winning_slot_index: row.winning_slot_index };
  }
  return {
    ...result, winning_option, special_type: row.special_type, special_option_ids: row.special_option_ids,
  };
}

export function readRounds(code: 'TEEN_PATTI', statuses: GreedyRoundStatus[]): Promise<Batch<CardResult, Totals>>;
export function readRounds(code: 'TEEN_PATTI', statuses: GreedyRoundStatus[], page: Page): Promise<Batch<CardResult>>;
export function readRounds(code: 'LUCKY_77', statuses: GreedyRoundStatus[], page?: Page): Promise<Batch<SlotResult>>;
export function readRounds(code: 'GREEDY' | 'GREEDY_CLASSIC', statuses: GreedyRoundStatus[], page?: Page): Promise<Batch<SpecialResult>>;
export async function readRounds(code: GameCode, statuses: GreedyRoundStatus[], page?: Page) {
  const prefix = tables[code];
  const rounds = Prisma.raw(prefix + '_rounds');
  const results = Prisma.raw(prefix + '_round_results');
  const statusType = Prisma.raw(prefix + '_round_status');
  const allowed = Prisma.join(statuses.map((s) => Prisma.sql`${s}::${statusType}`));
  const gameId = page ? Prisma.sql`${page.gameId}` : Prisma.sql`(SELECT id FROM games WHERE code = ${code})`;
  const teen = code === 'TEEN_PATTI';
  const extra = teen
    ? Prisma.sql`j.config_version_id, j.entropy_digest, j.audit_hash, j.hands, j.deal_attempt_count`
    : code === 'LUCKY_77' ? Prisma.sql`j.winning_slot_index` : Prisma.sql`j.special_type, j.special_option_ids`;
  const columns = Prisma.sql`
    r.id, r.round_number, r.status::text, r.result_reveal_at, r.closed_at,
    j.id AS result_id, j.algorithm_version, j.generated_at, j.revealed_at,
    j.winning_option_version_id, ${extra}
  `;
  // Limit before joining options or computing Teen Patti totals. Keep the
  // current result on a separate branch, never part of the public history.
  const current = page ? Prisma.empty : Prisma.sql`
    UNION ALL
    SELECT true AS is_current, ${columns}
      FROM ${rounds} r JOIN ${results} j ON j.round_id = r.id
     WHERE r.game_id = ${gameId}
       AND r.id = (SELECT current_round_id FROM ${Prisma.raw(prefix + '_runtime_state')}
                    WHERE game_id = ${gameId})
  `;
  const totals = teen && !page ? Prisma.sql`
    , CASE WHEN NOT p.is_current THEN
        (SELECT COALESCE(SUM(b.amount), 0)::text FROM teen_patti_bets b WHERE b.round_id = p.id)
      END AS bet_total
    , CASE WHEN NOT p.is_current THEN
        (SELECT COALESCE(SUM(u.total_payout), 0)::text FROM teen_patti_user_payouts u WHERE u.round_id = p.id)
      END AS payout_total
  ` : Prisma.empty;
  // Count only the open tail above the cached terminal prefix. A right join
  // preserves this count even when the requested page is empty.
  const count = page ? Prisma.sql`
    RIGHT JOIN (
      SELECT COUNT(*) AS recent_total FROM ${rounds} r
       WHERE r.game_id = ${gameId} AND r.round_number > ${page.through}
         AND r.status IN (${allowed})
         AND EXISTS (SELECT 1 FROM ${results} j WHERE j.round_id = r.id)
    ) t ON TRUE
  ` : Prisma.empty;
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT p.*, o.id AS option_id, o.code, o.name, o.image_url, o.display_order, o.is_enabled
           ${teen ? Prisma.empty : Prisma.sql`, o.payout_numerator, o.payout_denominator`}
           ${totals}
           ${page ? Prisma.sql`, t.recent_total` : Prisma.empty}
      FROM (
        (SELECT false AS is_current, ${columns}
           FROM ${rounds} r JOIN ${results} j ON j.round_id = r.id
          WHERE r.game_id = ${gameId} AND r.status IN (${allowed})
          ORDER BY r.round_number DESC LIMIT ${page?.limit ?? 21} OFFSET ${page?.skip ?? 0})
        ${current}
      ) p
      LEFT JOIN ${Prisma.raw(prefix + '_option_versions')} o ON o.id = p.winning_option_version_id
      ${count}
     ORDER BY p.round_number DESC
  `);
  const currentRow = rows.find((r) => r.is_current);
  return {
    current: currentRow ? resultOf(code, currentRow) : null,
    recentTotal: Number(rows[0]?.recent_total ?? 0n),
    items: rows.filter((r) => !r.is_current && r.id !== null).map((r) => ({
      id: r.id, round_number: r.round_number, status: r.status,
      result_reveal_at: r.result_reveal_at, closed_at: r.closed_at,
      result: resultOf(code, r),
      ...(teen && !page ? { total_bet_amount: r.bet_total, total_payout_amount: r.payout_total } : {}),
    })),
  };
}
