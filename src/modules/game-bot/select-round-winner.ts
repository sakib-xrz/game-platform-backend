import {
  pickBiasedWinner,
  pickNaturalWinner,
  type BiasedBetStake,
  type BiasedOption,
  type PickBiasedWinnerResult,
} from '@/modules/game-bot/biased-outcome';
import type { GameBotPolicyConfig } from '@/modules/game-bot/bot-policy';
import { loadPlayerRiskSnapshot } from '@/modules/game-bot/player-risk';
import { loadActiveWinTargets, pickTargetWinner } from '@/modules/game-bot/player-win-target';
import { logger } from '@/utils/logger';
import { recordSteeringDecision } from '@/modules/game-bot/steering-telemetry';
import { applyLimits, humanPayouts, isTargetReachable, pickPlanWinner, targetRtpBps } from './outcome-plan-picker';
import {
  budgetRoom,
  loadDailyRoom,
  loadPlanForRound,
  loadPlanTotals,
  type OutcomePlanRow,
  type PlanReservation,
} from './outcome-plan.service';
import {
  BIG_WINS_MULTIPLIER,
  evaluateHouseProfitSteering,
  getDailyHouseStat,
  getTodayDateString,
  loadGameHouseProfitConfig,
  roundPayoutCap,
  withoutPlanRounds,
  type BigWinsMode,
  type HouseProfitConfigData,
} from '@/modules/game-bot/profit-steering.service';
import { loadPlanStatsForDates } from './outcome-plan.service';
import { pickFairWinner, rtpPctToBps } from './fair-outcome';
import { loadSpecialStatsForDates } from '@/modules/special-rounds/special-round.stats';
import { WIN_STYLE_SHAPE, balanceRtpBps, balanceRtpPct, type HouseBalanceConfig } from './house-balance';
import {
  loadGlobalLossRoom,
  loadHouseBalanceConfig,
  loadPacing,
  loadUserRoundWinRules,
  recordInflightLoss,
} from './house-balance.service';
import { applyUserProfitCaps, selectTableRtpView } from './user-profit-cap';

type SelectInput = {
  options: BiasedOption[];
  bets: BiasedBetStake[];
  policy: GameBotPolicyConfig;
  game_code?: string;
  /** When betting opened; decides whether a profit/loss plan covers the round. */
  round_started_at?: Date | null;
};

export type RoundWinner = PickBiasedWinnerResult & {
  /** Set when a plan decided the round; save it with `reservePlanRound`. */
  plan_reservation?: PlanReservation;
};

/** The lower of the profit-rule cap and the bot-policy cap, scaled by big_wins_mode. */
const effectiveRoundCap = (rule_cap: bigint, policy_cap: bigint, mode: BigWinsMode): bigint => {
  const cap = rule_cap > 0n ? (policy_cap && policy_cap < rule_cap ? policy_cap : rule_cap) : policy_cap;
  const big_wins = BIG_WINS_MULTIPLIER[mode] ?? BIG_WINS_MULTIPLIER.balanced;
  return cap > 0n ? (cap * big_wins.numerator) / big_wins.denominator : cap;
};

/** Decide a round under a company profit/loss plan. */
const selectPlanWinner = async (
  plan: OutcomePlanRow,
  input: SelectInput & { game_code: string },
): Promise<RoundWinner> => {
  const { stake, payouts } = humanPayouts(input.options, input.bets);
  const human_user_ids = [...new Set(input.bets.filter((bet) => !bet.is_bot).map((bet) => bet.user_id))];
  const stat_date = getTodayDateString();
  const config = await loadGameHouseProfitConfig(input.game_code);
  const [totals, daily_room, win_targets] = await Promise.all([
    loadPlanTotals(plan.id),
    loadDailyRoom(input.game_code, stat_date, config.max_daily_loss_coins),
    loadActiveWinTargets(human_user_ids, input.game_code),
  ]);
  const round_cap = effectiveRoundCap(roundPayoutCap(config), input.policy.max_human_payout_per_round, config.big_wins_mode);
  const { allowed, limited } = applyLimits(payouts, stake, { budget_room: budgetRoom(plan, totals), daily_room, round_cap });
  const target_rtp_bps = targetRtpBps(plan.direction, plan.target_bps);

  // A player's win target still comes first, but only inside the money limits.
  const target_pick = win_targets.length ? pickTargetWinner(allowed.map((item) => item.option), input.bets, win_targets) : null;
  const pick = target_pick ?? pickPlanWinner({ allowed, stake, target_rtp_bps, totals });
  const payout = allowed.find((item) => item.option.id === pick.option_id)?.payout;
  if (payout === undefined) throw new Error('Plan picked an option outside its limits');
  const target_reachable = isTargetReachable(allowed, stake, target_rtp_bps);

  void recordSteeringDecision(input.game_code, {
    mode: 'OUTCOME_PLAN',
    allowed_option_ids: allowed.map((item) => item.option.id),
    max_allowed_human_payout: round_cap,
    target_human_win_rate: 0,
    big_wins_mode: config.big_wins_mode,
    reason: `Plan ${plan.direction} ${plan.target_bps / 100}% (${target_pick ? 'player win target' : 'target return'}; reachable: ${target_reachable ? 'yes' : 'no'}; options removed by limits: ${payouts.length - allowed.length})`,
  });

  return {
    option_id: pick.option_id,
    algorithm_suffix: 'biased-v4',
    entropy_digest: pick.entropy_digest,
    plan_reservation: {
      plan_id: plan.id,
      game_code: input.game_code,
      stat_date,
      max_daily_loss_coins: config.max_daily_loss_coins,
      stake,
      payout,
      human_user_ids,
      target_reachable,
      limited,
    },
  };
};

/**
 * Fair mode: the game's own odds, tilted to the admin's player RTP, inside the
 * daily loss limit and the round cap (both from the one house-profit config).
 * Bot-policy steering, cooling, jackpot locks and "block profitable players"
 * do not apply. A database error is thrown so the worker simply retries.
 */
const selectFairRoundWinner = async (
  config: HouseProfitConfigData,
  input: SelectInput & { game_code: string },
  balance: HouseBalanceConfig | null = null,
  balance_for_caps: HouseBalanceConfig | null = balance,
): Promise<RoundWinner> => {
  const stat_date = getTodayDateString();
  const human_user_ids = [...new Set(input.bets.filter((bet) => !bet.is_bot).map((bet) => bet.user_id))];
  const [game_room, today_full, today_plan, today_special, win_targets, global_room, pacing, user_rules] = await Promise.all([
    loadDailyRoom(input.game_code, stat_date, config.max_daily_loss_coins),
    getDailyHouseStat(input.game_code, stat_date),
    loadPlanStatsForDates(input.game_code, [stat_date]),
    loadSpecialStatsForDates(input.game_code, [stat_date]),
    // The balance system has no manual win targets; fair mode still checks them inside user profit caps.
    balance ? Promise.resolve([]) : loadActiveWinTargets(human_user_ids, input.game_code),
    balance ? loadGlobalLossRoom(balance, input.game_code) : Promise.resolve(null),
    balance && balance.rtp_override_pct === null ? loadPacing(balance) : Promise.resolve(null),
    balance_for_caps ? loadUserRoundWinRules(human_user_ids, balance_for_caps) : Promise.resolve(new Map()),
  ]);
  // Plan rounds and special rounds are left out, so neither is clawed back.
  const today = withoutPlanRounds(withoutPlanRounds(today_full, today_plan), today_special);
  const big_wins = BIG_WINS_MULTIPLIER[config.big_wins_mode] ?? BIG_WINS_MULTIPLIER.balanced;
  // The balance system has no fixed maximum win unless the admin turns the round cap on.
  const round_cap = balance && !balance.use_round_cap ? 0n : (roundPayoutCap(config) * big_wins.numerator) / big_wins.denominator;
  const daily_room = global_room !== null && global_room < game_room ? global_room : game_room;
  const limits = { budget_room: null, daily_room, round_cap };
  const target_rtp_bps = balance
    ? balanceRtpBps(balanceRtpPct(balance, pacing?.pacing ?? null, config.target_player_rtp_pct))
    : rtpPctToBps(config.target_player_rtp_pct);

  // An admin win target still comes first, inside both money limits and per-user monthly profit caps.
  if (win_targets.length) {
    const { stake, payouts } = humanPayouts(input.options, input.bets);
    const { allowed: company_allowed } = applyLimits(payouts, stake, limits);
    const { allowed } = applyUserProfitCaps(company_allowed, input.bets, user_rules);
    const target_pick = pickTargetWinner(allowed.map((item) => item.option), input.bets, win_targets);
    if (target_pick) {
      logger.info('player_win_target_round', { game_code: input.game_code, target_id: target_pick.target_id, user_id: target_pick.user_id });
      return { option_id: target_pick.option_id, algorithm_suffix: 'fair-v1', entropy_digest: target_pick.entropy_digest };
    }
  }

  const pick = pickFairWinner({
    options: input.options,
    bets: input.bets,
    target_rtp_bps,
    // Daily margin pacing already corrects for today across all games, so the
    // per-game correction is switched off there (zero totals = no correction).
    today: balance && balance.pacing_mode === 'daily_margin' && balance.rtp_override_pct === null
      ? { wagered: 0n, paid_out: 0n }
      : { wagered: today.total_wagered, paid_out: today.total_paid_out },
    limits,
    user_rules,
    shape: balance ? WIN_STYLE_SHAPE[balance.win_style] : 0,
  });

  if (balance) {
    const stake = input.bets.reduce((sum, bet) => (bet.is_bot ? sum : sum + bet.amount), 0n);
    await recordInflightLoss(input.game_code, pick.payout - stake);
  }

  const source = balance
    ? balance.rtp_override_pct !== null
      ? `balance system, manual RTP ${(target_rtp_bps / 100).toFixed(1)}%`
      : `balance system (${balance.pacing_mode === 'daily_margin' ? `daily margin ${balance.target_margin_pct}%` : `monthly target by day ${balance.monthly_target_day}`}), paced RTP ${(target_rtp_bps / 100).toFixed(1)}%, style ${balance.win_style}, loss room ${daily_room}, round cap ${round_cap > 0n ? round_cap : 'off'}`
    : `player RTP target ${(target_rtp_bps / 100).toFixed(1)}%`;
  void recordSteeringDecision(input.game_code, {
    mode: balance ? 'BALANCE_RTP' : 'FAIR_RTP',
    allowed_option_ids: [],
    max_allowed_human_payout: round_cap,
    target_human_win_rate: 0,
    big_wins_mode: config.big_wins_mode,
    reason: `Fair odds, ${source} (this round ${(pick.target_rtp * 100).toFixed(1)}%; limited: ${pick.limited ? 'yes' : 'no'}; user profit cap active: ${pick.user_limited ? 'yes' : 'no'})`,
  });

  return { option_id: pick.option_id, algorithm_suffix: pick.algorithm_suffix, entropy_digest: pick.entropy_digest };
};

export const selectRoundWinner = async (
  input: SelectInput,
): Promise<RoundWinner> => {
  let balance_config: HouseBalanceConfig | null = null;
  if (input.game_code && input.bets.some((bet) => !bet.is_bot && bet.amount > 0n)) {
    // Balance system on: every game uses fair odds at the paced RTP; plans,
    // win targets and the steered engine are all bypassed.
    balance_config = await loadHouseBalanceConfig();
    if (balance_config.enabled) {
      const config = await loadGameHouseProfitConfig(input.game_code);
      return selectFairRoundWinner(config, { ...input, game_code: input.game_code }, balance_config, balance_config);
    }

    const plan = await loadPlanForRound(input.game_code, input.round_started_at ?? null);
    if (plan) return selectPlanWinner(plan, { ...input, game_code: input.game_code });

    // Unlike the steered path, a config read error must not fall back to
    // other rules: loadGameHouseProfitConfig throws and the worker retries.
    const config = await loadGameHouseProfitConfig(input.game_code);
    if (config.outcome_mode === 'fair') {
      return selectFairRoundWinner(config, { ...input, game_code: input.game_code }, null, balance_config);
    }
  }

  const human_ids = input.bets.filter((bet) => !bet.is_bot).map((bet) => bet.user_id);
  const effective_balance = balance_config ?? (human_ids.length ? await loadHouseBalanceConfig() : null);
  const user_rules =
    effective_balance && human_ids.length && input.policy.enabled
      ? await loadUserRoundWinRules(human_ids, effective_balance)
      : new Map();
  const capOptions = (opts: BiasedOption[]): BiasedOption[] => {
    if (!user_rules.size || !opts.length) return opts;
    const { payouts } = humanPayouts(opts, input.bets);
    return applyUserProfitCaps(payouts, input.bets, user_rules).allowed.map((entry) => entry.option);
  };

  // Admin "let this player win back N coins" targets for players in this round.
  const win_targets = await loadActiveWinTargets(human_ids, input.game_code ?? 'default');
  const targetPick = () => {
    if (!win_targets.length) return null;
    const pick = pickTargetWinner(capOptions(input.options), input.bets, win_targets);
    if (pick) logger.info('player_win_target_round', { game_code: input.game_code, target_id: pick.target_id, user_id: pick.user_id });
    return pick;
  };

  if (!input.policy.enabled) {
    return targetPick() ?? pickNaturalWinner(input.options);
  }

  const risk = await loadPlayerRiskSnapshot(human_ids);

  // Evaluate House Profit Steering (Company 60% / Player 40%, Circuit Breaker, Weekly Lock, Anti-Profit Exit)
  const steering = await evaluateHouseProfitSteering({
    game_code: input.game_code ?? 'default',
    options: input.options,
    bets: input.bets,
  });

  void recordSteeringDecision(input.game_code ?? 'default', steering);

  // A win target beats every other rule except the daily loss emergency brake.
  if (steering.mode !== 'CIRCUIT_BREAKER_EMERGENCY') {
    const pick = targetPick();
    if (pick) return { option_id: pick.option_id, algorithm_suffix: pick.algorithm_suffix, entropy_digest: pick.entropy_digest };
  }

  const allowedSet = new Set(steering.allowed_option_ids);
  const constrainedOptions = input.options.filter((o) => allowedSet.has(o.id));
  const optionsToUse = capOptions(constrainedOptions.length ? constrainedOptions : input.options);

  // big_wins_mode scales how generous jackpots and the round payout cap are.
  const big_wins = BIG_WINS_MULTIPLIER[steering.big_wins_mode] ?? BIG_WINS_MULTIPLIER.balanced;
  const scaledMaxPayout = effectiveRoundCap(
    steering.max_allowed_human_payout,
    input.policy.max_human_payout_per_round,
    steering.big_wins_mode,
  );
  const base_rate =
    typeof steering.target_human_win_rate === 'number'
      ? steering.target_human_win_rate
      : input.policy.target_human_win_rate;
  const rtp_view = user_rules.size ? selectTableRtpView(input.bets, user_rules, 4_000) : null;

  return pickBiasedWinner({
    options: optionsToUse,
    bets: input.bets,
    target_human_win_rate: rtp_view?.throttled_only ? Math.min(base_rate, 0.08) : base_rate,
    min_human_bets_before_bias: input.policy.min_human_bets_before_bias,
    max_human_payout_per_round: scaledMaxPayout,
    cooling_user_ids: risk.cooling_user_ids,
    jackpot_blocked_user_ids: risk.jackpot_blocked_user_ids,
    jackpot_multiplier_threshold: input.policy.jackpot_multiplier_threshold,
    high_jackpot_allow_rate: input.policy.high_jackpot_allow_rate * big_wins.rate,
    mid_jackpot_allow_rate: input.policy.mid_jackpot_allow_rate * big_wins.rate,
  });
};
