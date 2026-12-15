import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';

/** Table names of one game; every game shares the same round/result layout. */
export type RoundTables = {
  prefix: 'greedy' | 'greedy_classic' | 'lucky_77' | 'teen_patti';
  /** Lucky 77 results also store which wheel slot won. */
  hasSlotIndex?: boolean;
  /** Greedy and Monk Wheel results can be special rounds. */
  hasSpecial?: boolean;
};

type Row = {
  id: string;
  round_number: bigint;
  status: string;
  betting_started_at: Date | null;
  betting_ends_at: Date | null;
  locked_at: Date | null;
  result_generated_at: Date | null;
  drawing_started_at: Date | null;
  result_reveal_at: Date | null;
  settlement_started_at: Date | null;
  settled_at: Date | null;
  closed_at: Date | null;
  cancelled_at: Date | null;
  cancellation_reason: string | null;
  created_at: Date;
  updated_at: Date;
  cv_id: string;
  cv_version: number;
  res_id: string | null;
  res_algorithm_version: string | null;
  res_entropy_digest: string | null;
  res_audit_hash: string | null;
  res_generated_at: Date | null;
  res_revealed_at: Date | null;
  res_winning_slot_index: number | null;
  res_special_type: string | null;
  opt_id: string | null;
  opt_code: string | null;
  opt_name: string | null;
  opt_image_url: string | null;
  bets: number;
  settlements: number;
  payouts: number;
  refunds: number;
};

/**
 * Newest rounds of a game with their result, winning option, config version
 * and activity counts — in ONE query. Each count is an index lookup on
 * round_id, so cost does not grow with the number of bets in the table.
 * Returns the same shape the Prisma-based round list returned.
 */
export const fetchLatestRounds = async (tables: RoundTables, game_id: string, limit: number, offset: number) => {
  const t = (name: string) => Prisma.raw(`${tables.prefix}_${name}`);
  const slot = tables.hasSlotIndex ? Prisma.sql`res.winning_slot_index` : Prisma.sql`NULL::int`;
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT
      r.id, r.round_number, r.status::text AS status,
      r.betting_started_at, r.betting_ends_at, r.locked_at, r.result_generated_at, r.drawing_started_at,
      r.result_reveal_at, r.settlement_started_at, r.settled_at, r.closed_at, r.cancelled_at,
      r.cancellation_reason, r.created_at, r.updated_at,
      cv.id AS cv_id, cv.version AS cv_version,
      res.id AS res_id, res.algorithm_version AS res_algorithm_version, res.entropy_digest AS res_entropy_digest,
      res.audit_hash AS res_audit_hash, res.generated_at AS res_generated_at, res.revealed_at AS res_revealed_at,
      ${slot} AS res_winning_slot_index,
      ${tables.hasSpecial ? Prisma.sql`res.special_type` : Prisma.sql`NULL::text`} AS res_special_type,
      o.id AS opt_id, o.code AS opt_code, o.name AS opt_name, o.image_url AS opt_image_url,
      (SELECT COUNT(*) FROM ${t('bets')} x WHERE x.round_id = r.id)::int AS bets,
      (SELECT COUNT(*) FROM ${t('bet_settlements')} x WHERE x.round_id = r.id)::int AS settlements,
      (SELECT COUNT(*) FROM ${t('user_payouts')} x WHERE x.round_id = r.id)::int AS payouts,
      (SELECT COUNT(*) FROM ${t('user_refunds')} x WHERE x.round_id = r.id)::int AS refunds
    FROM ${t('rounds')} r
    JOIN ${t('config_versions')} cv ON cv.id = r.config_version_id
    LEFT JOIN ${t('round_results')} res ON res.round_id = r.id
    LEFT JOIN ${t('option_versions')} o ON o.id = res.winning_option_version_id
    WHERE r.game_id = ${game_id}
    ORDER BY r.round_number DESC
    LIMIT ${limit} OFFSET ${offset}
  `);

  return rows.map((row) => ({
    id: row.id,
    round_number: row.round_number,
    status: row.status,
    betting_started_at: row.betting_started_at,
    betting_ends_at: row.betting_ends_at,
    locked_at: row.locked_at,
    result_generated_at: row.result_generated_at,
    drawing_started_at: row.drawing_started_at,
    result_reveal_at: row.result_reveal_at,
    settlement_started_at: row.settlement_started_at,
    settled_at: row.settled_at,
    closed_at: row.closed_at,
    cancelled_at: row.cancelled_at,
    cancellation_reason: row.cancellation_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
    config_version: { id: row.cv_id, version: row.cv_version },
    result: row.res_id
      ? {
          id: row.res_id,
          ...(tables.hasSlotIndex ? { winning_slot_index: row.res_winning_slot_index } : {}),
          algorithm_version: row.res_algorithm_version,
          entropy_digest: row.res_entropy_digest as string | null | undefined,
          audit_hash: row.res_audit_hash,
          generated_at: row.res_generated_at,
          revealed_at: row.res_revealed_at,
          ...(tables.hasSpecial ? { special_type: row.res_special_type } : {}),
          winning_option: row.opt_id ? { id: row.opt_id, code: row.opt_code, name: row.opt_name, image_url: row.opt_image_url } : null,
        }
      : null,
    _count: { bets: row.bets, settlements: row.settlements, payouts: row.payouts, refunds: row.refunds },
  }));
};

/** The round list can use the single-query fast path when no filter is set. */
export const hasRoundFilters = (query: { status?: unknown; round_number?: unknown; config_version?: unknown; winner?: unknown; from?: unknown; to?: unknown }) =>
  Boolean(query.status || query.round_number || query.config_version || query.winner || query.from || query.to);
