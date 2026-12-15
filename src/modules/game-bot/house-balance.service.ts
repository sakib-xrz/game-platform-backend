import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import config from '@/config';
import { redisClient } from '@/infrastructure/redis/redis.client';
import { logger } from '@/utils/logger';
import { dateRangeEndingAt, shiftDateString } from '@/utils/business-date';
import { ALL_GAMES_CODE, getTodayDateString } from './profit-steering.service';
import {
  DEFAULT_HOUSE_BALANCE_CONFIG,
  PACING_MODES,
  WIN_STYLES,
  dailyMarginRtp,
  globalLossRoom,
  monthOf,
  pacedRtp,
  remainingMonthDays,
  type DailyPacing,
  type HouseBalanceConfig,
  type Pacing,
  type PacingMode,
  type WinStyle,
} from './house-balance';

export const HOUSE_BALANCE_ID = 'global';

/** Config is re-read at most this often by a worker. */
const CONFIG_TTL_MS = 10_000;
/** The paced RTP is recomputed at most this often (it moves slowly). */
const PACING_TTL_MS = 60_000;
/** Another game's drawn round counts against the global room for this long. */
const INFLIGHT_TTL_MS = 120_000;
const INFLIGHT_KEY = 'house:balance:inflight';

type Row = {
  enabled: boolean;
  pacing_mode: string;
  target_margin_pct: number;
  use_round_cap: boolean;
  monthly_profit_target_coins: bigint;
  rtp_min_pct: number;
  rtp_max_pct: number;
  rtp_override_pct: number | null;
  global_daily_loss_limit_coins: bigint;
  month_floor_coins: bigint;
  win_style: string;
};

export const rowToBalanceConfig = (row: Row | null): HouseBalanceConfig =>
  row
    ? {
        enabled: row.enabled,
        pacing_mode: (PACING_MODES as readonly string[]).includes(row.pacing_mode) ? (row.pacing_mode as PacingMode) : 'daily_margin',
        target_margin_pct: row.target_margin_pct,
        use_round_cap: row.use_round_cap,
        monthly_profit_target_coins: row.monthly_profit_target_coins,
        rtp_min_pct: row.rtp_min_pct,
        rtp_max_pct: row.rtp_max_pct,
        rtp_override_pct: row.rtp_override_pct,
        global_daily_loss_limit_coins: row.global_daily_loss_limit_coins,
        month_floor_coins: row.month_floor_coins,
        win_style: (WIN_STYLES as readonly string[]).includes(row.win_style) ? (row.win_style as WinStyle) : 'balanced',
      }
    : DEFAULT_HOUSE_BALANCE_CONFIG;

const isMissingTable = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2021';

let config_cache: { at: number; value: HouseBalanceConfig } | null = null;

/**
 * The balance settings. Before the migration has run the table does not
 * exist and the system is simply off; any other database error is thrown so
 * the worker retries the round.
 */
export const loadHouseBalanceConfig = async (fresh = false): Promise<HouseBalanceConfig> => {
  if (!fresh && config_cache && Date.now() - config_cache.at < CONFIG_TTL_MS) return config_cache.value;
  try {
    const row = await prisma.houseBalanceConfig.findUnique({ where: { id: HOUSE_BALANCE_ID } });
    const value = rowToBalanceConfig(row);
    config_cache = { at: Date.now(), value };
    return value;
  } catch (error) {
    if (isMissingTable(error)) return DEFAULT_HOUSE_BALANCE_CONFIG;
    throw error;
  }
};

export const clearHouseBalanceCache = () => {
  config_cache = null;
  pacing_cache = null;
};

/** Share of today's business day that has passed (0–1). */
export const businessDayFractionDone = (now = new Date(), time_zone = config.business_timezone): number => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: time_zone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return (get('hour') * 3600 + get('minute') * 60 + get('second')) / 86_400;
};

export type MonthFigures = {
  business_date: string;
  month_start: string;
  days_in_month: number;
  day_of_month: number;
  days_elapsed: number;
  remaining_days: number;
  month_wagered: bigint;
  month_paid_out: bigint;
  month_profit: bigint;
  today_profit: bigint;
  today_wagered: bigint;
  today_paid_out: bigint;
  day_fraction_done: number;
  /** Average real-player wager per day over the last 30 finished days that had play. */
  avg_daily_wager: bigint;
};

/** Company figures (all games, real players only, as in daily_game_house_stats). */
export const loadMonthFigures = async (now = new Date()): Promise<MonthFigures> => {
  const business_date = getTodayDateString(now);
  const { month_start, days_in_month, day_of_month } = monthOf(business_date);
  const fraction = businessDayFractionDone(now);
  const history = dateRangeEndingAt(shiftDateString(business_date, -1), 30);
  const rows = await prisma.$queryRaw<
    Array<{ month_wagered: string; month_paid_out: string; today_wagered: string; today_paid_out: string; history_wagered: string; history_days: number }>
  >(Prisma.sql`
    SELECT
      COALESCE(SUM(total_wagered) FILTER (WHERE stat_date >= ${month_start} AND stat_date <= ${business_date}), 0)::text AS month_wagered,
      COALESCE(SUM(total_paid_out) FILTER (WHERE stat_date >= ${month_start} AND stat_date <= ${business_date}), 0)::text AS month_paid_out,
      COALESCE(SUM(total_wagered) FILTER (WHERE stat_date = ${business_date}), 0)::text AS today_wagered,
      COALESCE(SUM(total_paid_out) FILTER (WHERE stat_date = ${business_date}), 0)::text AS today_paid_out,
      COALESCE(SUM(total_wagered) FILTER (WHERE stat_date IN (${Prisma.join(history)})), 0)::text AS history_wagered,
      (COUNT(DISTINCT stat_date) FILTER (WHERE stat_date IN (${Prisma.join(history)}) AND total_wagered > 0))::int AS history_days
    FROM (
      SELECT stat_date, total_wagered, total_paid_out FROM daily_game_house_stats
      WHERE game_code <> ${ALL_GAMES_CODE}
        AND stat_date >= ${history[0]!} AND stat_date <= ${business_date}
      -- Special rounds are left out of pacing, so they are never clawed back.
      UNION ALL
      SELECT stat_date, -total_wagered, -total_paid_out FROM house_special_round_daily_stats
      WHERE stat_date >= ${history[0]!} AND stat_date <= ${business_date}
    ) figures`);
  const row = rows[0];
  if (!row) throw new Error('Month figures unavailable');
  const month_wagered = BigInt(row.month_wagered);
  const month_paid_out = BigInt(row.month_paid_out);
  const history_days = Number(row.history_days);
  return {
    business_date,
    month_start,
    days_in_month,
    day_of_month,
    days_elapsed: day_of_month - 1 + fraction,
    remaining_days: remainingMonthDays(business_date, fraction),
    month_wagered,
    month_paid_out,
    month_profit: month_wagered - month_paid_out,
    today_profit: BigInt(row.today_wagered) - BigInt(row.today_paid_out),
    today_wagered: BigInt(row.today_wagered),
    today_paid_out: BigInt(row.today_paid_out),
    day_fraction_done: fraction,
    avg_daily_wager: history_days > 0 ? BigInt(row.history_wagered) / BigInt(history_days) : 0n,
  };
};

export const pacingFor = (balance: HouseBalanceConfig, month: MonthFigures): Pacing =>
  pacedRtp({
    target: balance.monthly_profit_target_coins,
    month_profit: month.month_profit,
    month_wagered: month.month_wagered,
    avg_daily_wager: month.avg_daily_wager,
    remaining_days: month.remaining_days,
    days_elapsed: month.days_elapsed,
    days_in_month: month.days_in_month,
    rtp_min_pct: balance.rtp_min_pct,
    rtp_max_pct: balance.rtp_max_pct,
  });

export const dailyPacingFor = (balance: HouseBalanceConfig, month: MonthFigures): DailyPacing =>
  dailyMarginRtp({
    margin_pct: balance.target_margin_pct,
    today_wagered: month.today_wagered,
    today_paid_out: month.today_paid_out,
    avg_daily_wager: month.avg_daily_wager,
    day_fraction_done: month.day_fraction_done,
    rtp_min_pct: balance.rtp_min_pct,
    rtp_max_pct: balance.rtp_max_pct,
  });

export type AnyPacing = { mode: 'monthly_target'; pacing: Pacing } | { mode: 'daily_margin'; pacing: DailyPacing };

/** Paced RTP for the current mode. */
export const pacingForMode = (balance: HouseBalanceConfig, month: MonthFigures): AnyPacing =>
  balance.pacing_mode === 'monthly_target'
    ? { mode: 'monthly_target', pacing: pacingFor(balance, month) }
    : { mode: 'daily_margin', pacing: dailyPacingFor(balance, month) };

let pacing_cache: { at: number; key: string; value: AnyPacing } | null = null;

/** The paced RTP, recomputed at most once a minute. */
export const loadPacing = async (balance: HouseBalanceConfig): Promise<AnyPacing> => {
  const key = [
    getTodayDateString(),
    balance.pacing_mode,
    balance.target_margin_pct,
    balance.monthly_profit_target_coins,
    balance.rtp_min_pct,
    balance.rtp_max_pct,
  ].join('|');
  if (pacing_cache && pacing_cache.key === key && Date.now() - pacing_cache.at < PACING_TTL_MS) return pacing_cache.value;
  const value = pacingForMode(balance, await loadMonthFigures());
  pacing_cache = { at: Date.now(), key, value };
  return value;
};

/** Potential net loss of other games' rounds that were drawn but may not be settled yet. */
const otherGamesInflight = async (game_code: string): Promise<bigint> => {
  if (!redisClient.isReady) return 0n;
  try {
    const entries = await redisClient.hGetAll(INFLIGHT_KEY);
    const now = Date.now();
    let total = 0n;
    for (const [code, value] of Object.entries(entries ?? {})) {
      if (code === game_code) continue;
      const [amount, at] = value.split('@');
      if (!amount || !at || now - Number(at) > INFLIGHT_TTL_MS) continue;
      total += BigInt(amount);
    }
    return total;
  } catch (error) {
    logger.warn('house_balance_inflight_read_failed', { game_code, error });
    return 0n;
  }
};

/**
 * Remember what this game's just-drawn round may cost the company, so other
 * games leave room for it until it settles. Never throws.
 */
export const recordInflightLoss = async (game_code: string, net_loss: bigint): Promise<void> => {
  if (!redisClient.isReady) return;
  try {
    await redisClient.hSet(INFLIGHT_KEY, game_code, `${net_loss > 0n ? net_loss : 0n}@${Date.now()}`);
  } catch (error) {
    logger.warn('house_balance_inflight_write_failed', { game_code, error });
  }
};

/**
 * How much more the company may lose across all games right now: inside
 * the global daily loss limit and above the month floor, after drawn but
 * unsettled rounds (plan reservations and other games' rounds).
 */
export const loadGlobalLossRoom = async (balance: HouseBalanceConfig, game_code: string): Promise<bigint> => {
  const business_date = getTodayDateString();
  const { month_start } = monthOf(business_date);
  const [rows, inflight] = await Promise.all([
    prisma.$queryRaw<Array<{ today_profit: string; month_profit: string; pending: string }>>(Prisma.sql`
      SELECT
        (COALESCE((
          SELECT SUM(total_wagered - total_paid_out) FROM daily_game_house_stats
          WHERE game_code <> ${ALL_GAMES_CODE} AND stat_date = ${business_date}
        ), 0) - COALESCE((
          SELECT SUM(total_wagered - total_paid_out) FROM house_special_round_daily_stats
          WHERE stat_date = ${business_date}
        ), 0))::text AS today_profit,
        (COALESCE((
          SELECT SUM(total_wagered - total_paid_out) FROM daily_game_house_stats
          WHERE game_code <> ${ALL_GAMES_CODE} AND stat_date >= ${month_start} AND stat_date <= ${business_date}
        ), 0) - COALESCE((
          SELECT SUM(total_wagered - total_paid_out) FROM house_special_round_daily_stats
          WHERE stat_date >= ${month_start} AND stat_date <= ${business_date}
        ), 0))::text AS month_profit,
        COALESCE((
          SELECT SUM(GREATEST(0, (reserved_payout - actual_payout) - (reserved_stake - actual_stake)))
          FROM house_outcome_plan_rounds WHERE status = 'reserved'
        ), 0)::text AS pending`),
    otherGamesInflight(game_code),
  ]);
  const row = rows[0];
  if (!row) throw new Error('Global loss room unavailable');
  return globalLossRoom({
    global_daily_loss_limit: balance.global_daily_loss_limit_coins,
    today_profit: BigInt(row.today_profit),
    month_profit: BigInt(row.month_profit),
    month_floor: balance.month_floor_coins,
    pending: BigInt(row.pending) + inflight,
  });
};
