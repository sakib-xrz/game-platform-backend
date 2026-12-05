/**
 * Balance system (pure maths, no database access).
 *
 * The admin sets one monthly company profit target. Each round's player RTP
 * is the return that would land the month on that target, given what the
 * month has earned so far and how much is usually wagered in the days left:
 *
 *   house edge = (target − month-to-date profit) ÷ expected remaining wager
 *   player RTP = 1 − house edge, kept between the admin's min and max.
 *
 * Ahead of target → RTP rises toward the max; behind → it falls toward the
 * min. Once the target is reached the RTP sits at the max for the rest of the
 * month. Everything here is about all real players together; no individual
 * player is ever looked at.
 */

export const WIN_STYLES = ['frequent_small', 'balanced', 'rare_big'] as const;
export type WinStyle = (typeof WIN_STYLES)[number];

/**
 * Shape of the payout spread at the same RTP. Positive keeps rounds close to
 * the average return (many small wins), negative spreads them out (fewer but
 * bigger wins). Used by `tiltedChances` as a bounded quadratic tilt.
 */
export const WIN_STYLE_SHAPE: Record<WinStyle, number> = {
  frequent_small: 3,
  balanced: 0,
  rare_big: -2.5,
};

export type HouseBalanceConfig = {
  enabled: boolean;
  monthly_profit_target_coins: bigint;
  rtp_min_pct: number;
  rtp_max_pct: number;
  /** When set, this RTP is used instead of the paced one. */
  rtp_override_pct: number | null;
  /** Company loss today across all games may not go past this. */
  global_daily_loss_limit_coins: bigint;
  /** Month-to-date company profit (all games) may not go below this; may be negative. */
  month_floor_coins: bigint;
  win_style: WinStyle;
};

export const DEFAULT_HOUSE_BALANCE_CONFIG: HouseBalanceConfig = {
  enabled: false,
  monthly_profit_target_coins: 1_500_000n,
  rtp_min_pct: 90,
  rtp_max_pct: 100,
  rtp_override_pct: null,
  global_daily_loss_limit_coins: 500_000n,
  month_floor_coins: -500_000n,
  win_style: 'balanced',
};

/** RTP bounds the admin may choose from, in percent. */
export const RTP_LIMITS = { min: 80, max: 105 } as const;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** First day of the month and the number of days in it, for a YYYY-MM-DD business date. */
export const monthOf = (business_date: string): { month_start: string; days_in_month: number; day_of_month: number } => {
  const [year, month, day] = business_date.split('-').map(Number) as [number, number, number];
  const days_in_month = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { month_start: `${business_date.slice(0, 7)}-01`, days_in_month, day_of_month: day };
};

/**
 * Days left in the month counting the unfinished part of today.
 * `day_fraction_done` is how much of today's business day has passed (0–1).
 */
export const remainingMonthDays = (business_date: string, day_fraction_done: number): number => {
  const { days_in_month, day_of_month } = monthOf(business_date);
  return days_in_month - day_of_month + (1 - clamp(day_fraction_done, 0, 1));
};

export type PacingInput = {
  target: bigint;
  month_profit: bigint;
  month_wagered: bigint;
  /** Average real-player wager per day lately (for example the last 30 days). */
  avg_daily_wager: bigint;
  remaining_days: number;
  days_elapsed: number;
  days_in_month: number;
  rtp_min_pct: number;
  rtp_max_pct: number;
};

export type Pacing = {
  /** RTP the rounds use, in percent. */
  rtp_pct: number;
  /** RTP before the admin bounds were applied (may be outside them). */
  raw_rtp_pct: number;
  /** Where profit "should" be today on a straight line to the target. */
  pace_profit: bigint;
  /** Month profit minus pace (positive = ahead). */
  ahead_by: bigint;
  expected_remaining_wager: bigint;
  target_reached: boolean;
};

/** The player RTP that lands this month on the profit target. */
export const pacedRtp = (input: PacingInput): Pacing => {
  const lo = Math.min(input.rtp_min_pct, input.rtp_max_pct);
  const hi = Math.max(input.rtp_min_pct, input.rtp_max_pct);
  const share = input.days_in_month > 0 ? clamp(input.days_elapsed / input.days_in_month, 0, 1) : 1;
  const pace_profit = BigInt(Math.round(Number(input.target) * share));
  const target_reached = input.month_profit >= input.target;

  // Expected remaining wager: recent daily average over the days left. Early
  // in a month with no history the month's own rate is used instead.
  let per_day = input.avg_daily_wager;
  if (per_day <= 0n && input.days_elapsed > 0) {
    per_day = BigInt(Math.round(Number(input.month_wagered) / input.days_elapsed));
  }
  const expected_remaining_wager = BigInt(Math.max(0, Math.round(Number(per_day) * Math.max(0, input.remaining_days))));

  let raw_rtp_pct: number;
  if (target_reached) raw_rtp_pct = hi;
  else if (expected_remaining_wager <= 0n) raw_rtp_pct = lo;
  else raw_rtp_pct = 100 - (Number(input.target - input.month_profit) / Number(expected_remaining_wager)) * 100;

  return {
    rtp_pct: Number(clamp(raw_rtp_pct, lo, hi).toFixed(2)),
    raw_rtp_pct: Number(raw_rtp_pct.toFixed(2)),
    pace_profit,
    ahead_by: input.month_profit - pace_profit,
    expected_remaining_wager,
    target_reached,
  };
};

/** RTP the balance system wants now: the admin override, or the paced one. */
export const balanceRtpPct = (config: HouseBalanceConfig, pacing: Pacing | null, fallback_pct: number): number => {
  if (config.rtp_override_pct !== null && Number.isFinite(config.rtp_override_pct)) {
    return clamp(config.rtp_override_pct, RTP_LIMITS.min, RTP_LIMITS.max);
  }
  return pacing ? pacing.rtp_pct : fallback_pct;
};

/** Player RTP % as basis points, allowing the balance system's range (up to 105%). */
export const balanceRtpBps = (pct: number): number => Math.round(clamp(pct, RTP_LIMITS.min, RTP_LIMITS.max) * 100);

/**
 * Net loss the company may still take on (all games together): the smaller
 * of what today's global limit and the month floor leave, minus what other
 * games' undecided rounds may still cost. Never below zero.
 */
export const globalLossRoom = (input: {
  global_daily_loss_limit: bigint;
  today_profit: bigint;
  month_profit: bigint;
  month_floor: bigint;
  pending: bigint;
}): bigint => {
  const daily = input.global_daily_loss_limit + input.today_profit;
  const month = input.month_profit - input.month_floor;
  const room = (daily < month ? daily : month) - input.pending;
  return room > 0n ? room : 0n;
};

/** Biggest payout one player can get in one round: the round bet limit on the best-paying option. */
export const worstCaseSingleWin = (rows: Array<{ max_round_bet: bigint; payout_numerator: bigint; payout_denominator: bigint }>): {
  payout: bigint;
  net_win: bigint;
} =>
  rows.reduce(
    (max, row) => {
      if (row.payout_denominator <= 0n) return max;
      const payout = (row.max_round_bet * row.payout_numerator) / row.payout_denominator;
      return payout > max.payout ? { payout, net_win: payout - row.max_round_bet } : max;
    },
    { payout: 0n, net_win: 0n },
  );
