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

/**
 * daily_margin: every business day aims to end with the company keeping a
 * small share (target_margin_pct) of what was wagered that day, all games
 * together. monthly_target: the older fixed monthly profit amount.
 */
export const PACING_MODES = ['daily_margin', 'monthly_target'] as const;
export type PacingMode = (typeof PACING_MODES)[number];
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
  pacing_mode: PacingMode;
  /** daily_margin: share of the day's wagers the company aims to keep, in percent. */
  target_margin_pct: number;
  /** Also apply each game's per-round payout cap (off = no fixed maximum win). */
  use_round_cap: boolean;
  monthly_profit_target_coins: bigint;
  /** Day of the month (1–31) by which monthly_profit_target_coins must be filled. */
  monthly_target_day: number;
  /** Max net profit any single player may hold in a calendar month (0 = disabled). */
  max_user_monthly_profit_coins: bigint;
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

export const DEFAULT_MONTHLY_TARGET_DAY = 20;
export const DEFAULT_MAX_USER_MONTHLY_PROFIT_COINS = 1_000_000n;

export const DEFAULT_HOUSE_BALANCE_CONFIG: HouseBalanceConfig = {
  enabled: false,
  pacing_mode: 'daily_margin',
  target_margin_pct: 3,
  use_round_cap: false,
  monthly_profit_target_coins: 1_500_000n,
  monthly_target_day: DEFAULT_MONTHLY_TARGET_DAY,
  max_user_monthly_profit_coins: DEFAULT_MAX_USER_MONTHLY_PROFIT_COINS,
  rtp_min_pct: 90,
  rtp_max_pct: 110,
  rtp_override_pct: null,
  global_daily_loss_limit_coins: 500_000n,
  month_floor_coins: -500_000n,
  win_style: 'balanced',
};

/** RTP bounds the admin may choose from, in percent. */
export const RTP_LIMITS = { min: 80, max: 130 } as const;
/** Allowed daily margin, in percent. Negative = the company aims to pay out more than it takes in. */
export const MARGIN_LIMITS = { min: -10, max: 20 } as const;
/** Allowed target deadline day of the month. */
export const TARGET_DAY_LIMITS = { min: 1, max: 31 } as const;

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

/**
 * Days left until the end of `target_day` (default 20th of the month),
 * because play volume drops after the 20th so 100% of the monthly profit
 * target must be earned within days 1..target_day.
 */
export const remainingTargetDays = (
  business_date: string,
  day_fraction_done: number,
  target_day = DEFAULT_MONTHLY_TARGET_DAY,
): number => {
  const { days_in_month, day_of_month } = monthOf(business_date);
  const effective_target_day = clamp(Math.round(target_day), 1, days_in_month);
  const elapsed = day_of_month - 1 + clamp(day_fraction_done, 0, 1);
  return Math.max(0, effective_target_day - elapsed);
};

export type PacingInput = {
  target: bigint;
  /** Day of month (1–31) by which the full monthly target must be filled (default 20). */
  target_day?: number;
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
  /** Where profit "should" be today on a straight line to the target deadline day. */
  pace_profit: bigint;
  /** Month profit minus pace (positive = ahead). */
  ahead_by: bigint;
  expected_remaining_wager: bigint;
  /** Effective day of month by which the target is paced (e.g. 20). */
  target_days: number;
  /** Remaining days until the target deadline day (0 after the deadline). */
  remaining_target_days: number;
  target_reached: boolean;
};

/**
 * The player RTP that fills 100% of the monthly profit target by `target_day`
 * (default 20th), and then preserves that target over the low-volume tail of
 * the month (days 21–30/31) without bleeding profit back below target.
 */
export const pacedRtp = (input: PacingInput): Pacing => {
  const lo = Math.min(input.rtp_min_pct, input.rtp_max_pct);
  const hi = Math.max(input.rtp_min_pct, input.rtp_max_pct);
  const target_days =
    input.days_in_month > 0
      ? clamp(Math.round(input.target_day ?? DEFAULT_MONTHLY_TARGET_DAY), 1, input.days_in_month)
      : DEFAULT_MONTHLY_TARGET_DAY;
  const share = target_days > 0 ? clamp(input.days_elapsed / target_days, 0, 1) : 1;
  const pace_profit = BigInt(Math.round(Number(input.target) * share));
  const target_reached = input.month_profit >= input.target;

  // Expected remaining wager inside the target window (days 1..target_day).
  let per_day = input.avg_daily_wager;
  if (per_day <= 0n && input.days_elapsed > 0) {
    per_day = BigInt(Math.round(Number(input.month_wagered) / input.days_elapsed));
  }
  const remaining_target_days = Math.max(0, target_days - Math.max(0, input.days_elapsed));
  const expected_remaining_wager = BigInt(Math.max(0, Math.round(Number(per_day) * remaining_target_days)));

  let raw_rtp_pct: number;
  if (target_reached) {
    // Once the target is filled, run at break-even (100%) plus at most a gentle
    // return of any surplus above `target` over the remaining month, so we
    // never give back the target profit itself when rtp_max_pct > 100.
    const surplus = input.month_profit - input.target;
    const tail_wager = BigInt(Math.max(Number(per_day), Math.round(Number(per_day) * Math.max(1, input.remaining_days))));
    raw_rtp_pct = tail_wager > 0n ? 100 + (Number(surplus) / Number(tail_wager)) * 100 : 100;
  } else if (expected_remaining_wager > 0n) {
    raw_rtp_pct = 100 - (Number(input.target - input.month_profit) / Number(expected_remaining_wager)) * 100;
  } else if (per_day > 0n && input.remaining_days > 0) {
    // Past the 20th deadline and still below target: recover quickly over a
    // short quarter-day window (clamps to rtp_min_pct on any real shortfall,
    // while avoiding violent oscillation on a tiny 1-round dip).
    const catchup_wager = Math.max(1, Math.round(Number(per_day) * Math.min(0.25, input.remaining_days)));
    raw_rtp_pct = 100 - (Number(input.target - input.month_profit) / catchup_wager) * 100;
  } else {
    raw_rtp_pct = lo;
  }

  return {
    rtp_pct: Number(clamp(raw_rtp_pct, lo, hi).toFixed(2)),
    raw_rtp_pct: Number(raw_rtp_pct.toFixed(2)),
    pace_profit,
    ahead_by: input.month_profit - pace_profit,
    expected_remaining_wager,
    target_days,
    remaining_target_days: Number(remaining_target_days.toFixed(3)),
    target_reached,
  };
};

export type DailyPacingInput = {
  margin_pct: number;
  /** Today's real-player totals, all games. */
  today_wagered: bigint;
  today_paid_out: bigint;
  /** Usual real-player wager per day. */
  avg_daily_wager: bigint;
  /** Share of today's business day that has passed (0–1). */
  day_fraction_done: number;
  rtp_min_pct: number;
  rtp_max_pct: number;
};

export type DailyPacing = {
  rtp_pct: number;
  raw_rtp_pct: number;
  /** The day's goal before any correction (100 − margin). */
  base_rtp_pct: number;
  /** What today's players would have to be paid for the day to sit exactly on the margin. */
  today_target_paid_out: bigint;
  /** Positive: players are owed this much more today; negative: the company is behind. */
  owed_to_players: bigint;
  expected_remaining_wager: bigint;
};

/** Never spread a correction over less than this share of a normal day's wagers. */
const MIN_REMAINING_SHARE = 0.1;
/** Today's own wager pace is trusted once this share of the day has passed. */
const MIN_PACE_SHARE = 0.1;

/**
 * The player RTP that lands today (all games) on the target margin.
 * If players have been paid less than (100 − margin)% of today's wagers so
 * far, the RTP rises above it until they have caught up; if they have been
 * paid more, it falls. Only totals of all real players are used.
 */
export const dailyMarginRtp = (input: DailyPacingInput): DailyPacing => {
  const lo = Math.min(input.rtp_min_pct, input.rtp_max_pct);
  const hi = Math.max(input.rtp_min_pct, input.rtp_max_pct);
  const margin = clamp(Number.isFinite(input.margin_pct) ? input.margin_pct : 3, MARGIN_LIMITS.min, MARGIN_LIMITS.max);
  const base_rtp_pct = 100 - margin;
  const today_target_paid_out = (input.today_wagered * BigInt(Math.round(base_rtp_pct * 100))) / 10_000n;
  const owed_to_players = today_target_paid_out - input.today_paid_out;
  const done = clamp(input.day_fraction_done, 0, 1);
  const share_left = Math.max(MIN_REMAINING_SHARE, 1 - done);
  // On a busier-than-usual day, today's own pace predicts the rest of the day
  // better than the history average (once enough of the day has passed).
  const today_rate = done >= MIN_PACE_SHARE ? Number(input.today_wagered) / done : 0;
  const per_day = Math.max(Number(input.avg_daily_wager), today_rate);
  const expected_remaining_wager = BigInt(Math.round(per_day * share_left));
  const raw_rtp_pct =
    expected_remaining_wager > 0n
      ? base_rtp_pct + (Number(owed_to_players) / Number(expected_remaining_wager)) * 100
      : base_rtp_pct;
  return {
    rtp_pct: Number(clamp(raw_rtp_pct, lo, hi).toFixed(2)),
    raw_rtp_pct: Number(raw_rtp_pct.toFixed(2)),
    base_rtp_pct,
    today_target_paid_out,
    owed_to_players,
    expected_remaining_wager,
  };
};

/** RTP the balance system wants now: the admin override, or the paced one. */
export const balanceRtpPct = (config: HouseBalanceConfig, pacing: { rtp_pct: number } | null, fallback_pct: number): number => {
  if (config.rtp_override_pct !== null && Number.isFinite(config.rtp_override_pct)) {
    return clamp(config.rtp_override_pct, RTP_LIMITS.min, RTP_LIMITS.max);
  }
  return pacing ? pacing.rtp_pct : fallback_pct;
};

/** Player RTP % as basis points, allowing the balance system's range (up to 130%). */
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
