import { randomUUID } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { logger } from '@/utils/logger';
import { lossRoom, type PlanDirection } from './outcome-plan-picker';

/**
 * Database side of company profit/loss plans.
 *
 * Every function here lets database errors through on purpose: guessing
 * (e.g. "no plan" or "nothing lost today") could break a money limit. The
 * game worker simply tries the round again on its next tick.
 */

type Db = Prisma.TransactionClient | typeof prisma;

/** No plan may start earlier: 1 December 2026, 00:00 in Dhaka. */
export const OUTCOME_PLANS_FIRST_START = new Date('2026-12-01T00:00:00+06:00');

/** A loss plan ends once less than this share of its budget is left. */
const BUDGET_DONE_DIVISOR = 50n; // 2%

export type OutcomePlanRow = {
  id: string;
  game_code: string;
  direction: PlanDirection;
  target_bps: number;
  loss_budget_coins: bigint | null;
  starts_at: Date;
  ends_at: Date | null;
};

export type PlanTotals = {
  wagered: bigint;
  paid_out: bigint;
  rounds: number;
  unreachable_rounds: number;
  limited_rounds: number;
};

/** The result was decided for a plan that has since ended or run low on room. */
export class OutcomePlanStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutcomePlanStaleError';
  }
}

/** Decide again (a few times) when the plan changed before the result was saved. */
export const withFreshPlanDecision = async <T>(decide_and_save: () => Promise<T>, attempts = 3): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await decide_and_save();
    } catch (error) {
      if (!(error instanceof OutcomePlanStaleError) || attempt >= attempts) throw error;
      logger.warn('outcome_plan_decision_retry', { attempt, reason: error.message });
    }
  }
};

/** Database clock, so every server agrees on when plans start and end. */
export const databaseNow = async (db: Db = prisma): Promise<Date> => {
  const rows = await db.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT CURRENT_TIMESTAMP AS now`);
  if (!rows[0]) throw new Error('Database time unavailable');
  return rows[0].now;
};

/** Totals per plan (plans without rounds are left out). A drawn round counts in full until it is fully settled. */
export const loadPlansTotals = async (plan_ids: string[], db: Db = prisma): Promise<Map<string, PlanTotals>> => {
  if (!plan_ids.length) return new Map();
  const rows = await db.$queryRaw<Array<{
    plan_id: string; wagered: string; paid_out: string; rounds: number; unreachable_rounds: number; limited_rounds: number;
  }>>(Prisma.sql`
    SELECT
      plan_id,
      COALESCE(SUM(CASE WHEN status = 'settled' THEN actual_stake ELSE reserved_stake END), 0)::text AS wagered,
      COALESCE(SUM(CASE WHEN status = 'settled' THEN actual_payout ELSE reserved_payout END), 0)::text AS paid_out,
      COUNT(*)::int AS rounds,
      (COUNT(*) FILTER (WHERE NOT target_reachable))::int AS unreachable_rounds,
      (COUNT(*) FILTER (WHERE limited))::int AS limited_rounds
    FROM house_outcome_plan_rounds
    WHERE plan_id IN (${Prisma.join(plan_ids)}) AND status <> 'void'
    GROUP BY plan_id`);
  return new Map(
    rows.map(({ plan_id, ...row }) => [plan_id, { ...row, wagered: BigInt(row.wagered), paid_out: BigInt(row.paid_out) }]),
  );
};

export const loadPlanTotals = async (plan_id: string, db: Db = prisma): Promise<PlanTotals> =>
  (await loadPlansTotals([plan_id], db)).get(plan_id) ??
  { wagered: 0n, paid_out: 0n, rounds: 0, unreachable_rounds: 0, limited_rounds: 0 };

/** Net coins the plan may still lose; null when it has no budget. */
export const budgetRoom = (
  plan: Pick<OutcomePlanRow, 'loss_budget_coins'>,
  totals: Pick<PlanTotals, 'wagered' | 'paid_out'>,
): bigint | null =>
  plan.loss_budget_coins === null ? null : plan.loss_budget_coins - (totals.paid_out - totals.wagered);

export const isBudgetUsedUp = (
  plan: Pick<OutcomePlanRow, 'loss_budget_coins'>,
  totals: Pick<PlanTotals, 'wagered' | 'paid_out'>,
): boolean => {
  const room = budgetRoom(plan, totals);
  return room !== null && plan.loss_budget_coins !== null && room * BUDGET_DONE_DIVISOR < plan.loss_budget_coins;
};

/**
 * Net coins the company may still lose today in this game: the daily limit,
 * plus today's profit (or minus today's loss), minus what drawn rounds that
 * are not fully settled yet may still cost.
 */
export const loadDailyRoom = async (
  game_code: string,
  stat_date: string,
  max_daily_loss_coins: bigint,
  db: Db = prisma,
): Promise<bigint> => {
  const rows = await db.$queryRaw<Array<{ profit: string; pending: string }>>(Prisma.sql`
    SELECT
      (COALESCE((
        SELECT SUM(total_wagered - total_paid_out) FROM daily_game_house_stats
        WHERE game_code = ${game_code} AND stat_date = ${stat_date}
      ), 0)
      -- Special rounds never use up (or add to) the daily loss room.
      - COALESCE((
        SELECT SUM(total_wagered - total_paid_out) FROM house_special_round_daily_stats
        WHERE game_code = ${game_code} AND stat_date = ${stat_date}
      ), 0))::text AS profit,
      COALESCE((
        SELECT SUM(GREATEST(0, (reserved_payout - actual_payout) - (reserved_stake - actual_stake)))
        FROM house_outcome_plan_rounds
        WHERE game_code = ${game_code} AND status = 'reserved'
      ), 0)::text AS pending`);
  if (!rows[0]) throw new Error('Daily loss room unavailable');
  return max_daily_loss_coins + BigInt(rows[0].profit) - BigInt(rows[0].pending);
};

/** Close a plan. Returns false when it had already ended. */
export const completePlan = async (plan_id: string, end_reason: 'time' | 'budget', db: Db = prisma): Promise<boolean> => {
  const updated = await db.houseOutcomePlan.updateMany({
    where: { id: plan_id, status: 'active' },
    data: { status: 'completed', end_reason, ended_at: await databaseNow(db) },
  });
  if (updated.count) logger.info('outcome_plan_completed', { plan_id, end_reason });
  return updated.count > 0;
};

/**
 * The plan that decides this round, or null for the normal rules.
 * A round belongs to a plan only when its betting opened after the plan began.
 */
export const loadPlanForRound = async (game_code: string, round_started_at: Date | null): Promise<OutcomePlanRow | null> => {
  const plan = await prisma.houseOutcomePlan.findFirst({
    where: { game_code, status: 'active' },
    select: { id: true, game_code: true, direction: true, target_bps: true, loss_budget_coins: true, starts_at: true, ends_at: true },
  });
  if (!plan || !round_started_at || round_started_at < plan.starts_at) return null;
  if (plan.ends_at && plan.ends_at <= (await databaseNow())) {
    await completePlan(plan.id, 'time');
    return null;
  }
  return { ...plan, direction: plan.direction as PlanDirection };
};

/** What a plan decided for one round; saved together with the result. */
export type PlanReservation = {
  plan_id: string;
  game_code: string;
  stat_date: string;
  max_daily_loss_coins: bigint;
  stake: bigint;
  payout: bigint;
  human_user_ids: string[];
  target_reachable: boolean;
  limited: boolean;
};

/**
 * Record a plan round. Must run in the transaction that saves the result.
 * Throws OutcomePlanStaleError (nothing is saved) when the plan ended, or
 * its limits no longer allow this result, since the decision was made.
 */
export const reservePlanRound = async (
  tx: Prisma.TransactionClient,
  round_id: string,
  reservation: PlanReservation | undefined,
): Promise<void> => {
  if (!reservation) return;
  const { plan_id, game_code, stake, payout } = reservation;
  const locked = await tx.$queryRaw<Array<{
    loss_budget_coins: bigint | null; status: string; expired: boolean;
  }>>(Prisma.sql`
    SELECT loss_budget_coins, status, COALESCE(ends_at <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC', false) AS expired
    FROM house_outcome_plans WHERE id = ${plan_id} FOR UPDATE`);
  const plan = locked[0];
  if (!plan || plan.status !== 'active' || plan.expired) throw new OutcomePlanStaleError('plan has ended');

  const net_loss = payout - stake;
  if (net_loss > 0n) {
    const [totals, daily_room] = [
      await loadPlanTotals(plan_id, tx),
      await loadDailyRoom(game_code, reservation.stat_date, reservation.max_daily_loss_coins, tx),
    ];
    if (net_loss > lossRoom({ budget_room: budgetRoom(plan, totals), daily_room })) {
      throw new OutcomePlanStaleError('money limits changed');
    }
  }

  await tx.houseOutcomePlanRound.create({
    data: {
      plan_id,
      game_code,
      round_id,
      reserved_stake: stake,
      reserved_payout: payout,
      human_user_ids: reservation.human_user_ids,
      target_reachable: reservation.target_reachable,
      limited: reservation.limited,
    },
  });
  if (isBudgetUsedUp(plan, await loadPlanTotals(plan_id, tx))) await completePlan(plan_id, 'budget', tx);
};

/**
 * Add one settlement to its plan round (no-op for normal rounds). Runs in the
 * settlement transaction, next to the daily_game_house_stats update.
 */
export const recordPlanSettlement = async (
  tx: Db,
  input: { game_code: string; round_id: string; stat_date: string; players: Array<{ user_id: string; stake: bigint; payout: bigint }> },
): Promise<void> => {
  const round = await tx.houseOutcomePlanRound.findUnique({
    where: { game_code_round_id: { game_code: input.game_code, round_id: input.round_id } },
    select: { id: true, status: true, human_user_ids: true },
  });
  if (!round || round.status === 'void') return;

  // The same figures that went into daily_game_house_stats, so leaving plan
  // rounds out of the normal rules is exact.
  const wagered = input.players.reduce((sum, p) => sum + p.stake, 0n);
  const paid_out = input.players.reduce((sum, p) => sum + p.payout, 0n);
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO house_outcome_plan_daily_stats AS t (game_code, stat_date, total_wagered, total_paid_out, updated_at)
    VALUES (${input.game_code}, ${input.stat_date}, ${wagered}, ${paid_out}, CURRENT_TIMESTAMP)
    ON CONFLICT (game_code, stat_date) DO UPDATE SET
      total_wagered = t.total_wagered + EXCLUDED.total_wagered,
      total_paid_out = t.total_paid_out + EXCLUDED.total_paid_out,
      updated_at = CURRENT_TIMESTAMP`);

  // Plan progress counts exactly the players that were real at the draw (a
  // bot switched off in between must not use up the plan's budget).
  const real = input.players.filter((p) => round.human_user_ids.includes(p.user_id));
  if (!real.length) return;
  await tx.houseOutcomePlanRound.update({
    where: { id: round.id },
    data: {
      actual_stake: { increment: real.reduce((sum, p) => sum + p.stake, 0n) },
      actual_payout: { increment: real.reduce((sum, p) => sum + p.payout, 0n) },
    },
  });
};

/** All bets of the round are settled: its real figures now count. */
export const finishPlanRound = async (tx: Prisma.TransactionClient, game_code: string, round_id: string): Promise<void> => {
  await tx.houseOutcomePlanRound.updateMany({
    where: { game_code, round_id, status: 'reserved' },
    data: { status: 'settled', settled_at: new Date() },
  });
};

/** The round was cancelled (everyone is refunded), so it never cost anything. */
export const voidPlanRound = async (tx: Prisma.TransactionClient, game_code: string, round_id: string): Promise<void> => {
  await tx.houseOutcomePlanRound.updateMany({
    where: { game_code, round_id, status: 'reserved' },
    data: { status: 'void' },
  });
};

/**
 * Data purge: the daily figures follow daily_game_house_stats, but the plan
 * round itself stays, so deleting records never gives back spent budget.
 */
export const subtractPlanDailyStat = async (
  tx: Prisma.TransactionClient,
  input: { game_code: string; round_id: string; stat_date: string; wagered: bigint; paid_out: bigint },
): Promise<void> => {
  await tx.$executeRaw(Prisma.sql`
    UPDATE house_outcome_plan_daily_stats SET
      total_wagered = GREATEST(0, total_wagered - ${input.wagered}),
      total_paid_out = GREATEST(0, total_paid_out - ${input.paid_out}),
      updated_at = CURRENT_TIMESTAMP
    WHERE game_code = ${input.game_code} AND stat_date = ${input.stat_date}
      AND EXISTS (
        SELECT 1 FROM house_outcome_plan_rounds r
        WHERE r.game_code = ${input.game_code} AND r.round_id = ${input.round_id} AND r.status <> 'void'
      )`);
};

/** Plan-round totals for these dates, to leave out of the normal rules. */
export const loadPlanStatsForDates = async (
  game_code: string,
  stat_dates: string[],
): Promise<{ wagered: bigint; paid_out: bigint }> => {
  const rows = await prisma.houseOutcomePlanDailyStat.findMany({
    where: { game_code, stat_date: { in: stat_dates } },
    select: { total_wagered: true, total_paid_out: true },
  });
  return rows.reduce(
    (sum, row) => ({ wagered: sum.wagered + row.total_wagered, paid_out: sum.paid_out + row.total_paid_out }),
    { wagered: 0n, paid_out: 0n },
  );
};

export const newPlanGroupId = (): string => randomUUID();
