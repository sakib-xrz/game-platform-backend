import type { BiasedBetStake, BiasedOption } from './biased-outcome';
import type { OptionPayout } from './outcome-plan-picker';

/**
 * Per-player monthly profit cap & high-profit micro-win throttling (pure maths, no DB).
 *
 * 1. Monthly net profit ceiling (`max_user_monthly_profit_coins`, default 10 lakh):
 *    - No user at or below the cap may ever win a round whose net profit
 *      (payout − round stake) would push `month_net + net_win > cap`.
 *    - As a user's profit climbs (or runs ahead of a smooth monthly pace),
 *      both their single-round max net win and personal win probability taper
 *      down so their wins stay paced through month-end inside the cap.
 *
 * 2. High-profit accounts ("micro" mode — already at/above the monthly or
 *    lifetime profit cap, or manually flagged `small_wins_only` by an admin):
 *    - Can only ever win micro amounts (`microWinCapFor(cap)`, e.g. ≤ 2,500
 *      coins on a 10-lakh cap, and ≤ remaining monthly room when under cap)
 *      or partial multi-bet returns (`0 < payout ≤ stake`, where net ≤ 0).
 *    - Their personal RTP is throttled (~30%) so their excess profit trends
 *      down over time while still allowing occasional tiny wins.
 *    - Their stakes are excluded from normal players' table RTP calculation,
 *      preventing big-betting profitable accounts from dragging down other
 *      players' win percentage.
 */

export type UserProfitHistory = {
  user_id: string;
  /** Current calendar month net profit across all games (paid_out − wagered). */
  month_net: bigint;
  /** Lifetime net profit from GamePlayerRiskState (respects admin resets). */
  lifetime_net: bigint;
  /** Explicit admin toggle forcing micro-win mode regardless of profit amount. */
  small_wins_only: boolean;
};

export type UserProfitCapContext = {
  /** Max net profit per user per month; 0n disables the automatic monthly cap. */
  max_user_monthly_profit_coins: bigint;
  /** 1-indexed day of month (1..days_in_month). */
  day_of_month: number;
  days_in_month: number;
};

export type UserProfitTier = 'normal' | 'paced' | 'micro';

export type UserRoundWinRule = {
  user_id: string;
  tier: UserProfitTier;
  /** Maximum net profit (payout − total stake in round) allowed this round; null = unlimited. */
  max_net_win: bigint | null;
  /** Exclude this player's bets when computing normal players' table RTP tilt. */
  exclude_from_table_rtp: boolean;
  /** Personal target RTP (0..1) when no normal players are in the round; null = global RTP. */
  personal_rtp: number | null;
  /** Log-weight penalty subtracted from options where this player has net win > 0. */
  win_log_penalty: number;
};

/** Smallest "very small win" ceiling for micro-mode players, scaled to the monthly cap. */
export const microWinCapFor = (cap: bigint): bigint => {
  if (cap <= 0n) return 2_500n;
  const scaled = cap / 400n; // 10,00,000 -> 2,500
  const floor = cap < 5_000n ? (cap / 10n > 1n ? cap / 10n : 1n) : 500n;
  if (scaled < floor) return floor;
  return scaled > 5_000n ? 5_000n : scaled;
};

/** Compute one real player's win rule for the upcoming round. */
export const evaluateUserRoundWinRule = (
  history: UserProfitHistory,
  ctx: UserProfitCapContext,
): UserRoundWinRule => {
  const cap = ctx.max_user_monthly_profit_coins;
  const micro_cap = microWinCapFor(cap);
  const is_micro =
    history.small_wins_only ||
    (cap > 0n && (history.month_net >= cap || history.lifetime_net >= cap));

  if (is_micro) {
    let max_net_win: bigint;
    if (cap <= 0n) {
      max_net_win = micro_cap;
    } else if (history.month_net <= cap) {
      const monthly_room = cap - history.month_net;
      max_net_win = monthly_room < micro_cap ? monthly_room : micro_cap;
    } else if (history.month_net <= cap + micro_cap) {
      // Just above cap: pull back under cap first so the cap holds strictly.
      max_net_win = 0n;
    } else {
      // Pre-existing account far above cap: allow only tiny micro-wins at
      // low (~30%) personal RTP so profit trends steadily downward without a
      // 100%-loss lock.
      max_net_win = micro_cap;
    }
    return {
      user_id: history.user_id,
      tier: 'micro',
      max_net_win,
      exclude_from_table_rtp: true,
      personal_rtp: 0.30,
      win_log_penalty: 3.0,
    };
  }

  if (cap <= 0n) {
    return {
      user_id: history.user_id,
      tier: 'normal',
      max_net_win: null,
      exclude_from_table_rtp: false,
      personal_rtp: null,
      win_log_penalty: 0,
    };
  }

  // Since !is_micro and cap > 0n, history.month_net < cap -> monthly_room > 0n.
  const monthly_room = cap - history.month_net;

  if (history.month_net <= 0n && history.lifetime_net <= 0n) {
    return {
      user_id: history.user_id,
      tier: 'normal',
      max_net_win: monthly_room,
      exclude_from_table_rtp: false,
      personal_rtp: null,
      win_log_penalty: 0,
    };
  }

  const cap_num = Number(cap);
  const month_share = history.month_net > 0n ? Number(history.month_net) / cap_num : 0;
  const lifetime_share = history.lifetime_net > 0n ? (Number(history.lifetime_net) / cap_num) * 0.85 : 0;
  const day_ratio = Math.max(0, Math.min(1, ctx.day_of_month / Math.max(1, ctx.days_in_month)));
  // Smooth monthly envelope: 25% early-month cushion on day 1, rising to 100% by month-end.
  const pace_budget = cap_num * (0.25 + 0.75 * day_ratio);
  const pace_share = history.month_net > 0n ? Math.min(0.95, (Number(history.month_net) / Math.max(1, pace_budget)) * 0.75) : 0;
  const pressure = Math.max(month_share, lifetime_share, pace_share);

  if (pressure < 0.35) {
    return {
      user_id: history.user_id,
      tier: 'normal',
      max_net_win: monthly_room,
      exclude_from_table_rtp: false,
      personal_rtp: null,
      win_log_penalty: 0,
    };
  }

  if (pressure < 0.70) {
    const t = (pressure - 0.35) / 0.35;
    const step = monthly_room / 6n > micro_cap ? monthly_room / 6n : micro_cap;
    const max_net_win = step < monthly_room ? step : monthly_room;
    return {
      user_id: history.user_id,
      tier: 'paced',
      max_net_win,
      exclude_from_table_rtp: pressure >= 0.55,
      personal_rtp: Number((0.92 - 0.27 * t).toFixed(3)),
      win_log_penalty: Number((0.9 * t).toFixed(3)),
    };
  }

  const t = Math.min(1, (pressure - 0.70) / 0.30);
  const step = monthly_room / 12n > micro_cap ? monthly_room / 12n : micro_cap;
  const max_net_win = step < monthly_room ? step : monthly_room;
  return {
    user_id: history.user_id,
    tier: 'paced',
    max_net_win,
    exclude_from_table_rtp: true,
    personal_rtp: Number((0.65 - 0.30 * t).toFixed(3)),
    win_log_penalty: Number((0.9 + 1.8 * t).toFixed(3)),
  };
};

export const buildUserRoundWinRules = (
  histories: readonly UserProfitHistory[],
  ctx: UserProfitCapContext,
): Map<string, UserRoundWinRule> => {
  const map = new Map<string, UserRoundWinRule>();
  for (const history of histories) {
    map.set(history.user_id, evaluateUserRoundWinRule(history, ctx));
  }
  return map;
};

type UserStakeBook = {
  total_by_user: Map<string, bigint>;
  by_user_and_option: Map<string, Map<string, bigint>>;
};

const buildStakeBook = (bets: readonly BiasedBetStake[]): UserStakeBook => {
  const total_by_user = new Map<string, bigint>();
  const by_user_and_option = new Map<string, Map<string, bigint>>();
  for (const bet of bets) {
    if (bet.is_bot || bet.amount <= 0n) continue;
    total_by_user.set(bet.user_id, (total_by_user.get(bet.user_id) ?? 0n) + bet.amount);
    let per_opt = by_user_and_option.get(bet.user_id);
    if (!per_opt) {
      per_opt = new Map<string, bigint>();
      by_user_and_option.set(bet.user_id, per_opt);
    }
    per_opt.set(bet.option_id, (per_opt.get(bet.option_id) ?? 0n) + bet.amount);
  }
  return { total_by_user, by_user_and_option };
};

const payoutFor = (stake: bigint, option: Pick<BiasedOption, 'payout_numerator' | 'payout_denominator'>): bigint =>
  stake > 0n && option.payout_denominator > 0n ? (stake * option.payout_numerator) / option.payout_denominator : 0n;

export type FilteredUserCapOptions = {
  allowed: OptionPayout[];
  /** Matching log-weight penalties (≥ 0) for each item in `allowed`. */
  log_penalties: number[];
  /** True when at least one option was removed by per-user profit limits. */
  user_limited: boolean;
};

/**
 * Filter options that already passed company loss limits so no player exceeds
 * their per-round `max_net_win`. If every option breaks at least one player's
 * cap (e.g. multiple capped players bet across all options), falls back to the
 * option(s) with the smallest cap overshoot and lowest total payout.
 */
export const applyUserProfitCaps = (
  items: readonly OptionPayout[],
  bets: readonly BiasedBetStake[],
  rules: ReadonlyMap<string, UserRoundWinRule>,
): FilteredUserCapOptions => {
  if (!items.length) throw new Error('No winner options configured');
  if (!rules.size) {
    return { allowed: [...items], log_penalties: items.map(() => 0), user_limited: false };
  }

  const book = buildStakeBook(bets);
  const scored = items.map((item) => {
    let overshoot = 0n;
    let penalty = 0;
    for (const [user_id, total_stake] of book.total_by_user) {
      const rule = rules.get(user_id);
      if (!rule) continue;
      const stake_on_opt = book.by_user_and_option.get(user_id)?.get(item.option.id) ?? 0n;
      const net = payoutFor(stake_on_opt, item.option) - total_stake;
      if (net <= 0n) continue;
      if (rule.max_net_win !== null && net > rule.max_net_win) {
        overshoot += net - rule.max_net_win;
      }
      if (rule.win_log_penalty > 0) {
        penalty += rule.win_log_penalty;
      }
    }
    return { item, overshoot, penalty };
  });

  const clean = scored.filter((entry) => entry.overshoot === 0n);
  if (clean.length > 0) {
    return {
      allowed: clean.map((entry) => entry.item),
      log_penalties: clean.map((entry) => entry.penalty),
      user_limited: clean.length < items.length,
    };
  }

  // Fallback when capped players covered every option: minimize cap overshoot, then total payout.
  const min_overshoot = scored.reduce(
    (min, entry) => (entry.overshoot < min ? entry.overshoot : min),
    scored[0]!.overshoot,
  );
  const least_overshoot = scored.filter((entry) => entry.overshoot === min_overshoot);
  const min_payout = least_overshoot.reduce(
    (min, entry) => (entry.item.payout < min ? entry.item.payout : min),
    least_overshoot[0]!.item.payout,
  );
  const best = least_overshoot.filter((entry) => entry.item.payout === min_payout);
  return {
    allowed: best.map((entry) => entry.item),
    log_penalties: best.map((entry) => entry.penalty),
    user_limited: true,
  };
};

/**
 * Splits bets for table RTP calculation:
 * - When normal (non-excluded) real players are present, only their bets drive
 *   the round's RTP tilt, so high-profit accounts cannot distort or lower
 *   normal players' win percentage.
 * - When ONLY throttled/high-profit players are in the round, uses their bets
 *   at the lowest personal RTP among them (e.g. 30%) with no daily catch-up.
 */
export const selectTableRtpView = (
  bets: readonly BiasedBetStake[],
  rules: ReadonlyMap<string, UserRoundWinRule>,
  global_target_rtp_bps: number,
): {
  rtp_bets: BiasedBetStake[];
  effective_target_rtp_bps: number;
  throttled_only: boolean;
} => {
  const human_bets = bets.filter((bet) => !bet.is_bot && bet.amount > 0n);
  if (!rules.size || !human_bets.length) {
    return { rtp_bets: human_bets, effective_target_rtp_bps: global_target_rtp_bps, throttled_only: false };
  }

  const normal_bets = human_bets.filter((bet) => !rules.get(bet.user_id)?.exclude_from_table_rtp);
  if (normal_bets.length > 0) {
    return { rtp_bets: normal_bets, effective_target_rtp_bps: global_target_rtp_bps, throttled_only: false };
  }

  // Only throttled/high-profit players bet in this round.
  let min_personal_bps = global_target_rtp_bps;
  for (const bet of human_bets) {
    const personal = rules.get(bet.user_id)?.personal_rtp;
    if (personal !== null && personal !== undefined) {
      const bps = Math.round(personal * 10_000);
      if (bps < min_personal_bps) min_personal_bps = bps;
    }
  }
  return {
    rtp_bets: human_bets,
    effective_target_rtp_bps: min_personal_bps,
    throttled_only: true,
  };
};

/**
 * True when a random multi-winner special round (SALAD, PIZZA, FRUITS, JACKPOT)
 * would either give a micro-mode player a net win or push any player past
 * their allowed per-round `max_net_win`.
 */
export const doesSpecialRoundBreakUserCaps = (
  options: readonly Pick<BiasedOption, 'id' | 'payout_numerator' | 'payout_denominator'>[],
  winning_option_ids: readonly string[],
  bets: readonly BiasedBetStake[],
  rules: ReadonlyMap<string, UserRoundWinRule>,
): boolean => {
  if (!rules.size || !winning_option_ids.length) return false;
  const winners = new Set(winning_option_ids);
  const option_by_id = new Map(options.map((option) => [option.id, option]));
  const book = buildStakeBook(bets);

  for (const [user_id, total_stake] of book.total_by_user) {
    const rule = rules.get(user_id);
    if (!rule) continue;
    const per_opt = book.by_user_and_option.get(user_id);
    let total_payout = 0n;
    if (per_opt) {
      for (const [option_id, stake] of per_opt) {
        if (!winners.has(option_id)) continue;
        const opt = option_by_id.get(option_id);
        if (opt) total_payout += payoutFor(stake, opt);
      }
    }
    const net = total_payout - total_stake;
    if (net <= 0n) continue;
    if (rule.tier === 'micro') return true;
    if (rule.max_net_win !== null && net > rule.max_net_win) return true;
  }
  return false;
};
