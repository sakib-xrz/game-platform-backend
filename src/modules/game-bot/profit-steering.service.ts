import { randomUUID } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { isBotUserIdSync } from '@/modules/game-bot/bot-identity';
import type { BiasedBetStake, BiasedOption } from '@/modules/game-bot/biased-outcome';
import { loadSpecialStatsForDates } from '@/modules/special-rounds/special-round.stats';
import { logger } from '@/utils/logger';
import { businessDateString, dateRangeEndingAt } from '@/utils/business-date';
import { recordWinTargetProgress } from './player-win-target';
import { loadPlanStatsForDates, recordPlanSettlement } from './outcome-plan.service';

export type BigWinsMode = 'careful' | 'balanced' | 'open';

/** 'fair': the game's own odds, tilted to the player RTP, inside the daily loss limit. */
export type OutcomeMode = 'fair' | 'steered';
export const OUTCOME_MODES = ['fair', 'steered'] as const;

export type HouseProfitConfigData = {
  id: string;
  game_code: string;
  target_house_profit_pct: number; // default 60.0
  target_player_rtp_pct: number; // default 40.0
  max_daily_loss_coins: bigint; // default 3_000_000
  give_back_lost_pct: number; // default 10.0
  give_back_window_days: number; // default 8
  big_wins_mode: BigWinsMode;
  weekly_guarantee_enabled: boolean;
  min_weekly_profit_pct: number; // default 55.0
  /** Block options that would let a lifetime-profitable player win. */
  anti_profit_exit_enabled: boolean; // default true
  /** Max human payout per round, as % of max_daily_loss_coins. */
  round_payout_cap_pct_of_daily_loss: number; // default 10
  /** Max human payout per round during weekly recovery, as % of round stake. */
  weekly_recovery_payout_cap_pct: number; // default 20
  /** Weekly recovery only starts after this much has been wagered in 7 days. */
  weekly_min_wagered_coins: bigint; // default 100_000
  /** Normal-mode player RTP is kept between these bounds. */
  rtp_floor_pct: number; // default 20
  rtp_ceiling_pct: number; // default 60
  /** Give-back mode RTP never goes above this. */
  give_back_rtp_ceiling_pct: number; // default 80
  /** Which engine decides rounds that no profit/loss plan covers. */
  outcome_mode: OutcomeMode; // default 'steered'
};

export const DEFAULT_HOUSE_PROFIT_CONFIG: HouseProfitConfigData = {
  id: 'config_default',
  game_code: 'default',
  target_house_profit_pct: 60.0,
  target_player_rtp_pct: 40.0,
  max_daily_loss_coins: 3_000_000n,
  give_back_lost_pct: 10.0,
  give_back_window_days: 8,
  big_wins_mode: 'balanced',
  weekly_guarantee_enabled: true,
  min_weekly_profit_pct: 55.0,
  anti_profit_exit_enabled: true,
  round_payout_cap_pct_of_daily_loss: 10,
  weekly_recovery_payout_cap_pct: 20,
  weekly_min_wagered_coins: 100_000n,
  rtp_floor_pct: 20,
  rtp_ceiling_pct: 60,
  give_back_rtp_ceiling_pct: 80,
  outcome_mode: 'steered',
};

/**
 * How generous big wins (jackpots and the per-round payout cap) are:
 * careful halves them, balanced keeps them, open doubles them.
 */
export const BIG_WINS_MULTIPLIER: Record<BigWinsMode, { numerator: bigint; denominator: bigint; rate: number }> = {
  careful: { numerator: 1n, denominator: 2n, rate: 0.5 },
  balanced: { numerator: 1n, denominator: 1n, rate: 1 },
  open: { numerator: 2n, denominator: 1n, rate: 2 },
};

/** `pct` percent of `amount`, with two decimals of precision on the percent. */
export const percentOfCoins = (amount: bigint, pct: number): bigint => {
  if (!Number.isFinite(pct) || pct <= 0 || amount <= 0n) return 0n;
  return (amount * BigInt(Math.round(pct * 100))) / 10_000n;
};

/** Today's business date (YYYY-MM-DD, Asia/Dhaka by default). */
export const getTodayDateString = (now = new Date()): string => businessDateString(now);

/** Aggregate key that means "every game together". */
export const ALL_GAMES_CODE = 'all';

/** Like getGameHouseProfitConfig, but a database error is thrown, not hidden. */
export const loadGameHouseProfitConfig = async (
  game_code = 'default',
): Promise<HouseProfitConfigData> => {
  const config = await prisma.gameHouseProfitConfig.findFirst({
    where: {
      game_code: { in: [game_code, 'default'] },
    },
    orderBy: {
      game_code: game_code === 'default' ? 'asc' : 'desc',
    },
  });

  if (!config) return DEFAULT_HOUSE_PROFIT_CONFIG;

  return {
    id: config.id,
    game_code: config.game_code,
    target_house_profit_pct: config.target_house_profit_pct,
    target_player_rtp_pct: config.target_player_rtp_pct,
    max_daily_loss_coins: config.max_daily_loss_coins,
    give_back_lost_pct: config.give_back_lost_pct,
    give_back_window_days: config.give_back_window_days,
    big_wins_mode: config.big_wins_mode as BigWinsMode,
    weekly_guarantee_enabled: config.weekly_guarantee_enabled,
    min_weekly_profit_pct: config.min_weekly_profit_pct,
    anti_profit_exit_enabled: config.anti_profit_exit_enabled,
    round_payout_cap_pct_of_daily_loss: config.round_payout_cap_pct_of_daily_loss,
    weekly_recovery_payout_cap_pct: config.weekly_recovery_payout_cap_pct,
    weekly_min_wagered_coins: config.weekly_min_wagered_coins,
    rtp_floor_pct: config.rtp_floor_pct,
    rtp_ceiling_pct: config.rtp_ceiling_pct,
    give_back_rtp_ceiling_pct: config.give_back_rtp_ceiling_pct,
    outcome_mode: config.outcome_mode === 'fair' ? 'fair' : 'steered',
  };
};

/** Load house profit configuration for a specific game, falling back to 'default' */
export const getGameHouseProfitConfig = async (
  game_code = 'default',
): Promise<HouseProfitConfigData> => {
  try {
    return await loadGameHouseProfitConfig(game_code);
  } catch (error) {
    logger.warn('Failed to load GameHouseProfitConfig, using default', { error, game_code });
    return DEFAULT_HOUSE_PROFIT_CONFIG;
  }
};

export type DailyHouseFinancialSummary = {
  total_wagered: bigint;
  total_paid_out: bigint;
  house_profit: bigint;
  house_kept_pct: number;
  total_bets: number;
  total_players: number;
};

const EMPTY_SUMMARY: DailyHouseFinancialSummary = {
  total_wagered: 0n,
  total_paid_out: 0n,
  house_profit: 0n,
  house_kept_pct: 0,
  total_bets: 0,
  total_players: 0,
};

const keptPct = (wagered: bigint, paid_out: bigint): number =>
  wagered > 0n ? (Number(wagered - paid_out) / Number(wagered)) * 100 : 0;

/**
 * Per-game stat rows only. The legacy 'all' rows are no longer written: the
 * all-games figure is always the sum of the per-game rows, which removes the
 * single hot row every settlement used to fight over.
 */
const gameCodeFilter = (game_code: string) =>
  game_code === ALL_GAMES_CODE
    ? { game_code: { not: ALL_GAMES_CODE } }
    : { game_code };

/** Unique real players across the given dates (and game, unless 'all'). */
const countUniquePlayers = async (
  game_code: string,
  stat_dates: string[],
): Promise<number> => {
  const rows = await prisma.dailyPlayerGameStat.findMany({
    where: { stat_date: { in: stat_dates }, ...gameCodeFilter(game_code) },
    select: { user_id: true },
    distinct: ['user_id'],
  });
  return rows.length;
};

/** Sum house stats for a game (or 'all') over a set of business dates. */
export const getHouseStatForDates = async (
  game_code: string,
  stat_dates: string[],
): Promise<DailyHouseFinancialSummary> => {
  try {
    const rows = await prisma.dailyGameHouseStat.findMany({
      where: { stat_date: { in: stat_dates }, ...gameCodeFilter(game_code) },
    });
    if (!rows.length) return { ...EMPTY_SUMMARY };

    let total_wagered = 0n;
    let total_paid_out = 0n;
    let total_bets = 0;
    let legacy_players = 0;
    for (const row of rows) {
      total_wagered += row.total_wagered;
      total_paid_out += row.total_paid_out;
      total_bets += row.total_bets;
      legacy_players = Math.max(legacy_players, row.total_players);
    }

    // Days recorded before per-player stats existed only have the old
    // per-row player figure, so never report fewer than that.
    const unique_players = await countUniquePlayers(game_code, stat_dates).catch(() => 0);

    return {
      total_wagered,
      total_paid_out,
      house_profit: total_wagered - total_paid_out,
      house_kept_pct: keptPct(total_wagered, total_paid_out),
      total_bets,
      total_players: Math.max(unique_players, legacy_players),
    };
  } catch (error) {
    logger.error('Failed to load house stats', { error, game_code, stat_dates });
    return { ...EMPTY_SUMMARY };
  }
};

/** Load the financial summary of one business day. */
export const getDailyHouseStat = async (
  game_code: string,
  stat_date: string = getTodayDateString(),
): Promise<DailyHouseFinancialSummary> => getHouseStatForDates(game_code, [stat_date]);

/** Load the financial summary of the last `days` business days (inclusive). */
export const getRollingHouseStat = async (
  game_code: string,
  days: number,
  end_date: string = getTodayDateString(),
): Promise<DailyHouseFinancialSummary> =>
  getHouseStatForDates(game_code, dateRangeEndingAt(end_date, days));

/** Load rolling 7-day financial summary */
export const getRolling7DayHouseStat = async (
  game_code: string,
  end_date: string = getTodayDateString(),
): Promise<DailyHouseFinancialSummary> => getRollingHouseStat(game_code, 7, end_date);

/** Net result (payout - wagered) of each player over the last `days` business days. */
export const getPlayerWindowNet = async (
  user_ids: string[],
  days: number,
  end_date: string = getTodayDateString(),
): Promise<Map<string, bigint>> => {
  const result = new Map<string, bigint>();
  if (!user_ids.length) return result;
  try {
    const rows = await prisma.dailyPlayerGameStat.groupBy({
      by: ['user_id'],
      where: {
        user_id: { in: user_ids },
        stat_date: { in: dateRangeEndingAt(end_date, days) },
      },
      _sum: { total_wagered: true, total_paid_out: true },
    });
    for (const row of rows) {
      result.set(
        row.user_id,
        (row._sum.total_paid_out ?? 0n) - (row._sum.total_wagered ?? 0n),
      );
    }
  } catch (error) {
    logger.warn('Failed to load player give-back window', { error });
  }
  return result;
};

export type RecordSettlementStatsInput = {
  game_code: string;
  round_id: string;
  human_bets: Array<{
    user_id: string;
    stake: bigint;
    payout: bigint;
    /** Number of individual bets behind this stake (defaults to 1). */
    bet_count?: number;
  }>;
};

type StatsClient = Prisma.TransactionClient | typeof prisma;

/**
 * Record settled financials into DailyPlayerGameStat, DailyGameHouseStat and
 * GamePlayerRiskState. Every write is a single atomic upsert/increment, so
 * concurrent settlements can never overwrite each other's totals.
 */
export const recordSettledRoundFinancials = async (
  input: RecordSettlementStatsInput,
  tx: StatsClient = prisma,
): Promise<void> => {
  const humans = input.human_bets.filter((b) => !isBotUserIdSync(b.user_id));
  if (!humans.length) return;

  const stat_date = getTodayDateString();

  // Merge multiple entries for the same player into one.
  const per_user = new Map<string, { stake: bigint; payout: bigint; bets: number }>();
  for (const bet of humans) {
    const current = per_user.get(bet.user_id) ?? { stake: 0n, payout: 0n, bets: 0 };
    current.stake += bet.stake;
    current.payout += bet.payout;
    current.bets += Math.max(1, bet.bet_count ?? 1);
    per_user.set(bet.user_id, current);
  }

  let total_wagered = 0n;
  let total_paid_out = 0n;
  let total_bets = 0;
  let new_players = 0;

  for (const [user_id, totals] of per_user) {
    total_wagered += totals.stake;
    total_paid_out += totals.payout;
    total_bets += totals.bets;

    const rows = await tx.$queryRaw<Array<{ inserted: boolean }>>(Prisma.sql`
      INSERT INTO daily_player_game_stats AS t (
        id, user_id, game_code, stat_date,
        total_wagered, total_paid_out, total_bets, created_at, updated_at
      )
      VALUES (
        ${randomUUID()}, ${user_id}, ${input.game_code}, ${stat_date},
        ${totals.stake}, ${totals.payout}, ${totals.bets},
        CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
      ON CONFLICT (user_id, game_code, stat_date) DO UPDATE SET
        total_wagered = t.total_wagered + EXCLUDED.total_wagered,
        total_paid_out = t.total_paid_out + EXCLUDED.total_paid_out,
        total_bets = t.total_bets + EXCLUDED.total_bets,
        updated_at = CURRENT_TIMESTAMP
      RETURNING (xmax = 0) AS inserted
    `);
    if (rows[0]?.inserted) new_players += 1;

    await recordWinTargetProgress(tx, { user_id, game_code: input.game_code, stake: totals.stake, payout: totals.payout });

    await tx.gamePlayerRiskState.upsert({
      where: { user_id },
      create: {
        user_id,
        lifetime_wagered: totals.stake,
        lifetime_payout: totals.payout,
        lifetime_net_profit: totals.payout - totals.stake,
      },
      update: {
        lifetime_wagered: { increment: totals.stake },
        lifetime_payout: { increment: totals.payout },
        lifetime_net_profit: { increment: totals.payout - totals.stake },
      },
    });
  }

  const house_profit = total_wagered - total_paid_out;
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO daily_game_house_stats AS t (
      id, game_code, stat_date, total_wagered, total_paid_out, house_profit,
      house_kept_pct, total_bets, total_players, created_at, updated_at
    )
    VALUES (
      ${randomUUID()}, ${input.game_code}, ${stat_date},
      ${total_wagered}, ${total_paid_out}, ${house_profit},
      ${keptPct(total_wagered, total_paid_out)}, ${total_bets}, ${new_players},
      CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    )
    ON CONFLICT (game_code, stat_date) DO UPDATE SET
      total_wagered = t.total_wagered + EXCLUDED.total_wagered,
      total_paid_out = t.total_paid_out + EXCLUDED.total_paid_out,
      house_profit = (t.total_wagered + EXCLUDED.total_wagered)
        - (t.total_paid_out + EXCLUDED.total_paid_out),
      house_kept_pct = CASE
        WHEN t.total_wagered + EXCLUDED.total_wagered > 0 THEN
          ((t.total_wagered + EXCLUDED.total_wagered)
            - (t.total_paid_out + EXCLUDED.total_paid_out))::float8
          / (t.total_wagered + EXCLUDED.total_wagered)::float8 * 100
        ELSE 0
      END,
      total_bets = t.total_bets + EXCLUDED.total_bets,
      total_players = t.total_players + EXCLUDED.total_players,
      updated_at = CURRENT_TIMESTAMP
  `);

  await recordPlanSettlement(tx, {
    game_code: input.game_code,
    round_id: input.round_id,
    stat_date,
    players: [...per_user].map(([user_id, totals]) => ({ user_id, stake: totals.stake, payout: totals.payout })),
  });
};

export type SteeringDecision = {
  mode:
    | 'CIRCUIT_BREAKER_EMERGENCY'
    | 'WEEKLY_GUARANTEE_RECOVERY'
    | 'ANTI_PROFIT_EXIT_BLOCKED'
    | 'GIVE_BACK_BOOST'
    | 'TARGET_60_40_ENFORCED'
    | 'NATURAL_BALANCED'
    | 'OUTCOME_PLAN'
    | 'FAIR_RTP'
    | 'BALANCE_RTP';
  allowed_option_ids: string[];
  /** 0 means "no extra cap from the profit engine". */
  max_allowed_human_payout: bigint;
  target_human_win_rate: number;
  big_wins_mode: BigWinsMode;
  reason: string;
};

/** Per-round human payout cap derived from the daily loss limit (0 = none). */
export const roundPayoutCap = (config: HouseProfitConfigData): bigint =>
  percentOfCoins(config.max_daily_loss_coins, config.round_payout_cap_pct_of_daily_loss);

/** Calculate payout for an option */
const calculateOptionPayout = (
  amount: bigint,
  payout_numerator: bigint,
  payout_denominator: bigint,
): bigint => {
  if (payout_denominator <= 0n) return 0n;
  return (amount * payout_numerator) / payout_denominator;
};

/**
 * Evaluates the game state, daily limits, weekly targets, and player P&L
 * to dictate which options are legally allowed to win this round.
 */
export const evaluateHouseProfitSteering = async (input: {
  game_code: string;
  options: BiasedOption[];
  bets: BiasedBetStake[];
}): Promise<SteeringDecision> => {
  const config = await getGameHouseProfitConfig(input.game_code);
  const decision = await decideSteering(config, input);
  return { ...decision, big_wins_mode: config.big_wins_mode };
};

/** The summary without rounds that a company profit/loss plan decided. */
export const withoutPlanRounds = (
  stat: DailyHouseFinancialSummary,
  plan: { wagered: bigint; paid_out: bigint },
): DailyHouseFinancialSummary => {
  if (plan.wagered === 0n && plan.paid_out === 0n) return stat;
  const total_wagered = stat.total_wagered > plan.wagered ? stat.total_wagered - plan.wagered : 0n;
  const total_paid_out = stat.total_paid_out > plan.paid_out ? stat.total_paid_out - plan.paid_out : 0n;
  return {
    ...stat,
    total_wagered,
    total_paid_out,
    house_profit: total_wagered - total_paid_out,
    house_kept_pct: keptPct(total_wagered, total_paid_out),
  };
};

const decideSteering = async (
  config: HouseProfitConfigData,
  input: { game_code: string; options: BiasedOption[]; bets: BiasedBetStake[] },
): Promise<Omit<SteeringDecision, 'big_wins_mode'>> => {
  const today = getTodayDateString();
  // The daily loss limit counts every round. The profit targets leave out
  // rounds decided by a plan, or a planned loss would be clawed back here.
  // Special rounds are left out of every steering figure (they are paid as
  // drawn and never compensated for); reports still count them.
  const fullTodayStat = withoutPlanRounds(
    await getDailyHouseStat(input.game_code, today),
    await loadSpecialStatsForDates(input.game_code, [today]),
  );
  const todayStat = withoutPlanRounds(fullTodayStat, await loadPlanStatsForDates(input.game_code, [today]));
  const weeklyStat = withoutPlanRounds(
    withoutPlanRounds(
      await getRolling7DayHouseStat(input.game_code, today),
      await loadPlanStatsForDates(input.game_code, dateRangeEndingAt(today, 7)),
    ),
    await loadSpecialStatsForDates(input.game_code, dateRangeEndingAt(today, 7)),
  );

  const human_bets = input.bets.filter((b) => !b.is_bot);
  const total_human_stake = human_bets.reduce((sum, b) => sum + b.amount, 0n);

  // If no human bet this round, any option is safe
  if (!human_bets.length || total_human_stake <= 0n) {
    return {
      mode: 'NATURAL_BALANCED',
      allowed_option_ids: input.options.map((o) => o.id),
      max_allowed_human_payout: 0n,
      target_human_win_rate: 0.40,
      reason: 'No human bets in this round',
    };
  }

  // Calculate payout on each option
  const optionPayoutMap = new Map<string, bigint>();
  for (const option of input.options) {
    let payout = 0n;
    for (const bet of human_bets) {
      if (bet.option_id === option.id) {
        payout += calculateOptionPayout(
          bet.amount,
          option.payout_numerator,
          option.payout_denominator,
        );
      }
    }
    optionPayoutMap.set(option.id, payout);
  }

  // Load human player risk states
  const human_ids = [...new Set(human_bets.map((b) => b.user_id))];
  const playerStates = await prisma.gamePlayerRiskState.findMany({
    where: { user_id: { in: human_ids } },
  });
  const playerStateMap = new Map(playerStates.map((s) => [s.user_id, s]));

  // 1. CIRCUIT BREAKER CHECK (Max Daily Loss Cap)
  // If today's net loss hits or exceeds max_daily_loss_coins, freeze all payouts!
  // A limit of 0 (or less) means "not configured" — never freeze payouts
  // just because the day has not made a profit yet.
  const daily_loss_limit_hit =
    config.max_daily_loss_coins > 0n &&
    fullTodayStat.house_profit < 0n &&
    fullTodayStat.house_profit <= -config.max_daily_loss_coins;
  if (daily_loss_limit_hit) {
    // Only zero-payout or net-profitable options allowed
    const safeOptions = input.options.filter(
      (o) => (optionPayoutMap.get(o.id) ?? 0n) === 0n,
    );
    const optionsToUse = safeOptions.length ? safeOptions : input.options;
    return {
      mode: 'CIRCUIT_BREAKER_EMERGENCY',
      allowed_option_ids: optionsToUse.map((o) => o.id),
      max_allowed_human_payout: 0n,
      target_human_win_rate: 0,
      reason: `Daily loss cap of ${config.max_daily_loss_coins} reached (current profit: ${fullTodayStat.house_profit})`,
    };
  }

  // 2. WEEKLY GUARANTEE RECOVERY
  // If weekly margin drops below min_weekly_profit_pct (default 55%), steer strictly to company profit
  if (
    config.weekly_guarantee_enabled &&
    weeklyStat.total_wagered > config.weekly_min_wagered_coins &&
    weeklyStat.house_kept_pct < config.min_weekly_profit_pct
  ) {
    // Restrict payout to the configured % of this round's stake.
    const max_recovery_payout = percentOfCoins(
      total_human_stake,
      config.weekly_recovery_payout_cap_pct,
    );
    const safeOptions = input.options.filter(
      (o) => (optionPayoutMap.get(o.id) ?? 0n) <= max_recovery_payout,
    );
    const optionsToUse = safeOptions.length ? safeOptions : input.options;
    return {
      mode: 'WEEKLY_GUARANTEE_RECOVERY',
      allowed_option_ids: optionsToUse.map((o) => o.id),
      max_allowed_human_payout: max_recovery_payout,
      target_human_win_rate: 0.15,
      reason: `Weekly profit margin (${weeklyStat.house_kept_pct.toFixed(1)}%) below target ${config.min_weekly_profit_pct}%`,
    };
  }

  // 3. ANTI-PROFIT EXIT ENFORCEMENT
  // Check if any human player in this round has lifetime_net_profit > 0 (they are ahead of the house)
  const netProfitableUsers = new Set<string>();
  for (const uid of human_ids) {
    const state = playerStateMap.get(uid);
    if (state && state.lifetime_net_profit > 0n) {
      netProfitableUsers.add(uid);
    }
  }

  // If there are players in profit, block options where they would win more!
  if (config.anti_profit_exit_enabled && netProfitableUsers.size > 0) {
    const safeOptions = input.options.filter((o) => {
      // Check if any profitable user bet on this option
      const winningStake = human_bets
        .filter((b) => b.option_id === o.id && netProfitableUsers.has(b.user_id))
        .reduce((sum, b) => sum + b.amount, 0n);
      return winningStake === 0n;
    });

    if (safeOptions.length > 0) {
      return {
        mode: 'ANTI_PROFIT_EXIT_BLOCKED',
        allowed_option_ids: safeOptions.map((o) => o.id),
        max_allowed_human_payout: 0n,
        target_human_win_rate: 0,
        reason: 'Blocked options where lifetime profitable users would win',
      };
    }
  }

  // Calculate human options and average payout multiplier
  let totalHumanOptionPayout = 0n;
  let humanOptionCount = 0;
  for (const option of input.options) {
    const payout = optionPayoutMap.get(option.id) ?? 0n;
    if (payout > 0n) {
      totalHumanOptionPayout += payout;
      humanOptionCount += 1;
    }
  }

  // Effective multiplier when human wins (payout / stake)
  const avgMultiplier =
    humanOptionCount > 0 && total_human_stake > 0n
      ? Math.max(
          1.0,
          Number(totalHumanOptionPayout / BigInt(humanOptionCount)) /
            Number(total_human_stake),
        )
      : 2.5;

  // 4. GIVE-BACK TO NET LOSERS & SURPLUS RETENTION BOOST
  // Active when house is in profit surplus (profit % >= target) OR players in this round have net losses
  const windowNet = await getPlayerWindowNet(human_ids, config.give_back_window_days);
  const netLoserIds = new Set<string>();
  for (const uid of human_ids) {
    const state = playerStateMap.get(uid);
    const window_net = windowNet.get(uid) ?? 0n;
    if ((state && state.lifetime_net_profit < 0n) || window_net < 0n) {
      netLoserIds.add(uid);
    }
  }

  const isSurplus =
    todayStat.total_wagered > 0n &&
    todayStat.house_kept_pct >= config.target_house_profit_pct;

  if (isSurplus || netLoserIds.size > 0) {
    // Dynamic boosted RTP target: base target + surplus share + give_back_lost_pct
    let dynamicRtp = config.target_player_rtp_pct / 100; // 0.40
    if (isSurplus) {
      const surplusMargin = todayStat.house_kept_pct - config.target_house_profit_pct;
      dynamicRtp += Math.min(0.30, (surplusMargin / 100) * 0.45);
    }
    if (netLoserIds.size > 0) {
      dynamicRtp += config.give_back_lost_pct / 100;
    }
    const baseRtp = config.target_player_rtp_pct / 100;
    const giveBackCeiling = Math.max(baseRtp, config.give_back_rtp_ceiling_pct / 100);
    const finalRtp = Math.min(giveBackCeiling, Math.max(baseRtp, dynamicRtp));

    // Win rate = RTP / effective multiplier
    const finalRate = Math.min(0.75, Math.max(0.12, finalRtp / avgMultiplier));

    const max_cap = roundPayoutCap(config);
    const safeOptions = max_cap > 0n
      ? input.options.filter((o) => (optionPayoutMap.get(o.id) ?? 0n) <= max_cap)
      : input.options;
    const optionsToUse = safeOptions.length ? safeOptions : input.options;

    return {
      mode: 'GIVE_BACK_BOOST',
      allowed_option_ids: optionsToUse.map((o) => o.id),
      max_allowed_human_payout: max_cap,
      target_human_win_rate: finalRate,
      reason: `Surplus profit / net loser give-back active (target RTP: ${(finalRtp * 100).toFixed(0)}%, win rate: ${(finalRate * 100).toFixed(1)}%, house kept: ${todayStat.house_kept_pct.toFixed(1)}%)`,
    };
  }

  // 5. NORMAL 60:40 TARGET BALANCING
  // Dynamic closed-loop RTP controller
  let targetRtp = config.target_player_rtp_pct / 100; // 0.40
  if (todayStat.total_wagered > 10_000n) {
    const error = todayStat.house_kept_pct - config.target_house_profit_pct;
    // Error > 0: house in surplus -> increase RTP
    // Error < 0: house under target -> decrease RTP
    targetRtp += (error / 100) * 0.35;
  }
  const rtpFloor = Math.min(config.rtp_floor_pct, config.rtp_ceiling_pct) / 100;
  const rtpCeiling = Math.max(config.rtp_floor_pct, config.rtp_ceiling_pct) / 100;
  const clampedRtp = Math.min(rtpCeiling, Math.max(rtpFloor, targetRtp));

  // Win rate = RTP / effective multiplier
  const clampedWinRate = Math.min(
    0.65,
    Math.max(0.08, clampedRtp / avgMultiplier),
  );

  const max_cap = roundPayoutCap(config);
  const safeOptions = max_cap > 0n
    ? input.options.filter((o) => (optionPayoutMap.get(o.id) ?? 0n) <= max_cap)
    : input.options;
  const optionsToUse = safeOptions.length ? safeOptions : input.options;

  return {
    mode: 'TARGET_60_40_ENFORCED',
    allowed_option_ids: optionsToUse.map((o) => o.id),
    max_allowed_human_payout: max_cap,
    target_human_win_rate: clampedWinRate,
    reason: `Target 60:40 enforced with dynamic ${(clampedWinRate * 100).toFixed(1)}% win rate (target RTP: ${(clampedRtp * 100).toFixed(0)}%, avg mult: ${avgMultiplier.toFixed(1)}x)`,
  };
};
