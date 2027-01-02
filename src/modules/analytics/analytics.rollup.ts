import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { logger } from '@/utils/logger';

/**
 * Incremental dashboard rollups.
 *
 * Every tick folds the rows created in (watermark, cutoff] from the bet,
 * payout, refund, deposit/withdrawal and wallet-ledger tables into two small
 * per-day tables. The dashboard then sums a few hundred rows instead of
 * scanning millions of bets.
 *
 * - cutoff = now - SETTLE_LAG: a row's created_at is set when its transaction
 *   starts, and bet/settlement transactions time out after 10s, so anything
 *   older than the lag is guaranteed to be committed and visible.
 * - Each window is applied in one transaction together with the watermark,
 *   so a crash can never count a row twice or skip it.
 * - A Postgres advisory lock keeps two workers from rolling up at once.
 */

export const ROLLUP_SOURCE = 'dashboard_v1';
export const ROLLUP_TIMEZONE = 'Asia/Dhaka';
const SETTLE_LAG_MS = 60_000;
/** Largest window per transaction, so the first backfill runs in small steps. */
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
const ADVISORY_LOCK_KEY = 482_910_377;

type GameSource = { bucket: string; bets: string; payouts: string; refunds: string };

export const ROLLUP_GAMES: GameSource[] = [
  { bucket: 'GREEDY', bets: 'greedy_bets', payouts: 'greedy_user_payouts', refunds: 'greedy_user_refunds' },
  { bucket: 'GREEDY_CLASSIC', bets: 'greedy_classic_bets', payouts: 'greedy_classic_user_payouts', refunds: 'greedy_classic_user_refunds' },
  { bucket: 'LUCKY_77', bets: 'lucky_77_bets', payouts: 'lucky_77_user_payouts', refunds: 'lucky_77_user_refunds' },
  { bucket: 'TEEN_PATTI', bets: 'teen_patti_bets', payouts: 'teen_patti_user_payouts', refunds: 'teen_patti_user_refunds' },
];

/** Business date (YYYY-MM-DD in Asia/Dhaka) of a UTC timestamp column. */
const dayOf = (column: string) =>
  Prisma.raw(`to_char((${column} AT TIME ZONE 'UTC') AT TIME ZONE '${ROLLUP_TIMEZONE}', 'YYYY-MM-DD')`);

const notBot = (column: string) =>
  Prisma.raw(`NOT EXISTS (SELECT 1 FROM game_bots gb WHERE gb.id = ${column})`);

type Tx = Prisma.TransactionClient;

const upsertTotals = (
  tx: Tx,
  select: Prisma.Sql,
  columns: string[],
): Promise<number> => {
  const cols = Prisma.raw(columns.join(', '));
  const updates = Prisma.raw(columns.map((column) => `${column} = t.${column} + EXCLUDED.${column}`).join(', '));
  return tx.$executeRaw(Prisma.sql`
    INSERT INTO analytics_daily_totals AS t (stat_date, bucket, ${cols}, updated_at)
    ${select}
    ON CONFLICT (stat_date, bucket) DO UPDATE SET ${updates}, updated_at = CURRENT_TIMESTAMP
  `);
};

/** Fold every source row with from < created_at <= to into the rollup tables. */
export const applyRollupWindow = async (tx: Tx, from: Date, to: Date): Promise<void> => {
  for (const game of ROLLUP_GAMES) {
    const bucket = game.bucket;
    await upsertTotals(tx, Prisma.sql`
      SELECT ${dayOf('b.created_at')}, ${bucket}, COALESCE(SUM(b.amount), 0), COUNT(*), CURRENT_TIMESTAMP
      FROM ${Prisma.raw(game.bets)} b
      WHERE b.created_at > ${from} AND b.created_at <= ${to} AND ${notBot('b.user_id')}
      GROUP BY 1
    `, ['bet_amount', 'bet_count']);
    await upsertTotals(tx, Prisma.sql`
      SELECT ${dayOf('p.created_at')}, ${bucket}, COALESCE(SUM(p.total_payout), 0), CURRENT_TIMESTAMP
      FROM ${Prisma.raw(game.payouts)} p
      WHERE p.created_at > ${from} AND p.created_at <= ${to} AND ${notBot('p.user_id')}
      GROUP BY 1
    `, ['payout_amount']);
    await upsertTotals(tx, Prisma.sql`
      SELECT ${dayOf('f.created_at')}, ${bucket}, COALESCE(SUM(f.total_bet_amount), 0), CURRENT_TIMESTAMP
      FROM ${Prisma.raw(game.refunds)} f
      WHERE f.created_at > ${from} AND f.created_at <= ${to} AND ${notBot('f.user_id')}
      GROUP BY 1
    `, ['refund_amount']);
  }

  await upsertTotals(tx, Prisma.sql`
    SELECT ${dayOf('d.created_at')}, 'PLATFORM', COALESCE(SUM(d.converted_amount), 0), COUNT(*), CURRENT_TIMESTAMP
    FROM platform_coin_deposits d
    WHERE d.created_at > ${from} AND d.created_at <= ${to}
    GROUP BY 1
  `, ['deposit_amount', 'deposit_count']);
  await upsertTotals(tx, Prisma.sql`
    SELECT ${dayOf('w.created_at')}, 'PLATFORM', COALESCE(SUM(w.transferred_amount), 0), COUNT(*), CURRENT_TIMESTAMP
    FROM platform_coin_withdrawals w
    WHERE w.created_at > ${from} AND w.created_at <= ${to}
    GROUP BY 1
  `, ['withdrawal_amount', 'withdrawal_count']);

  await tx.$executeRaw(Prisma.sql`
    INSERT INTO analytics_daily_users AS t (stat_date, user_id, bet_total, bet_count, won, refunded, coins_added)
    SELECT
      ${dayOf('wl.created_at')},
      wl.user_id,
      COALESCE(SUM(CASE WHEN wl.type = 'bet_debit' THEN -wl.amount ELSE 0 END), 0),
      COUNT(*) FILTER (WHERE wl.type = 'bet_debit'),
      COALESCE(SUM(CASE WHEN wl.type = 'win_credit' THEN wl.amount ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN wl.type = 'bet_refund' THEN wl.amount ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN wl.type IN ('purchase_credit', 'admin_credit') THEN wl.amount ELSE 0 END), 0)
    FROM wallet_ledger wl
    WHERE wl.created_at > ${from} AND wl.created_at <= ${to}
      AND wl.type IN ('bet_debit', 'win_credit', 'bet_refund', 'purchase_credit', 'admin_credit')
    GROUP BY 1, 2
    ON CONFLICT (stat_date, user_id) DO UPDATE SET
      bet_total = t.bet_total + EXCLUDED.bet_total,
      bet_count = t.bet_count + EXCLUDED.bet_count,
      won = t.won + EXCLUDED.won,
      refunded = t.refunded + EXCLUDED.refunded,
      coins_added = t.coins_added + EXCLUDED.coins_added
  `);
};

/** Oldest created_at across all sources (used once, when no watermark exists yet). */
const earliestSourceRow = async (): Promise<Date | null> => {
  const tables = [
    ...ROLLUP_GAMES.flatMap((game) => [game.bets, game.payouts, game.refunds]),
    'platform_coin_deposits',
    'platform_coin_withdrawals',
    'wallet_ledger',
  ];
  const rows = await prisma.$queryRaw<Array<{ earliest: Date | null }>>(Prisma.sql`
    SELECT MIN(earliest) AS earliest FROM (
      ${Prisma.join(tables.map((table) => Prisma.sql`SELECT MIN(created_at) AS earliest FROM ${Prisma.raw(table)}`), ' UNION ALL ')}
    ) all_sources
  `);
  return rows[0]?.earliest ?? null;
};

export type RollupStatus = { watermark: Date | null; lag_ms: number | null; caught_up: boolean };

export const getRollupStatus = async (): Promise<RollupStatus> => {
  const state = await prisma.analyticsRollupState.findUnique({ where: { source: ROLLUP_SOURCE } });
  if (!state) return { watermark: null, lag_ms: null, caught_up: false };
  const lag_ms = Date.now() - state.watermark.getTime();
  return { watermark: state.watermark, lag_ms, caught_up: lag_ms <= SETTLE_LAG_MS + 5 * 60_000 };
};

/**
 * Advance the rollup as far as possible within `budget_ms`.
 * Returns how many windows were applied.
 */
export const runAnalyticsRollup = async (budget_ms = 10_000): Promise<number> => {
  const started = Date.now();
  let windows = 0;

  const existing = await prisma.analyticsRollupState.findUnique({ where: { source: ROLLUP_SOURCE } });
  let watermark: Date;
  if (existing) {
    watermark = existing.watermark;
  } else {
    const earliest = await earliestSourceRow();
    const created = await prisma.analyticsRollupState.upsert({
      where: { source: ROLLUP_SOURCE },
      create: { source: ROLLUP_SOURCE, watermark: new Date((earliest ?? new Date()).getTime() - 1) },
      update: {},
    });
    watermark = created.watermark;
  }

  // Fix the upper bound for this tick. Moving it after each transaction
  // creates thousands of tiny windows while a caught-up worker chases now.
  // The next scheduled tick starts at the exact committed watermark.
  const cutoff_limit = started - SETTLE_LAG_MS;
  while (Date.now() - started < budget_ms) {
    const from: Date = watermark;
    if (from.getTime() >= cutoff_limit) break;
    const to: Date = new Date(Math.min(cutoff_limit, from.getTime() + MAX_WINDOW_MS));

    const next: Date | null = await prisma.$transaction(
      async (tx): Promise<Date | null> => {
        const locked = await tx.$queryRaw<Array<{ locked: boolean }>>(
          Prisma.sql`SELECT pg_try_advisory_xact_lock(${ADVISORY_LOCK_KEY}) AS locked`,
        );
        if (!locked[0]?.locked) return null;
        // Re-read under the lock: another worker may have advanced it.
        const current = await tx.analyticsRollupState.findUnique({ where: { source: ROLLUP_SOURCE } });
        if (!current) return null;
        if (current.watermark.getTime() !== from.getTime()) return current.watermark;
        await applyRollupWindow(tx, from, to);
        await tx.analyticsRollupState.update({ where: { source: ROLLUP_SOURCE }, data: { watermark: to } });
        return to;
      },
      { timeout: 120_000, maxWait: 5_000 },
    );
    if (!next || next.getTime() === watermark.getTime()) break;
    watermark = next;
    windows += 1;
  }
  return windows;
};

let rollup_running = false;

/** Worker tick: never overlaps itself and never throws. */
export const runAnalyticsRollupTick = async (): Promise<void> => {
  if (rollup_running) return;
  rollup_running = true;
  try {
    const windows = await runAnalyticsRollup();
    if (windows > 1) logger.info('analytics_rollup_progress', { windows });
  } catch (error) {
    logger.warn('analytics_rollup_failed', { error: error instanceof Error ? error.message : String(error) });
  } finally {
    rollup_running = false;
  }
};
