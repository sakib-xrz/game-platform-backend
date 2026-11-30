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
  getTodayDateString,
  loadGameHouseProfitConfig,
  roundPayoutCap,
  type BigWinsMode,
} from '@/modules/game-bot/profit-steering.service';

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

export const selectRoundWinner = async (
  input: SelectInput,
): Promise<RoundWinner> => {
  if (input.game_code && input.bets.some((bet) => !bet.is_bot && bet.amount > 0n)) {
    const plan = await loadPlanForRound(input.game_code, input.round_started_at ?? null);
    if (plan) return selectPlanWinner(plan, { ...input, game_code: input.game_code });
  }

  const human_ids = input.bets.filter((bet) => !bet.is_bot).map((bet) => bet.user_id);
  // Admin "let this player win back N coins" targets for players in this round.
  const win_targets = await loadActiveWinTargets(human_ids, input.game_code ?? 'default');
  const targetPick = () => {
    if (!win_targets.length) return null;
    const pick = pickTargetWinner(input.options, input.bets, win_targets);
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
  const optionsToUse = constrainedOptions.length ? constrainedOptions : input.options;

  // big_wins_mode scales how generous jackpots and the round payout cap are.
  const big_wins = BIG_WINS_MULTIPLIER[steering.big_wins_mode] ?? BIG_WINS_MULTIPLIER.balanced;
  const scaledMaxPayout = effectiveRoundCap(
    steering.max_allowed_human_payout,
    input.policy.max_human_payout_per_round,
    steering.big_wins_mode,
  );

  return pickBiasedWinner({
    options: optionsToUse,
    bets: input.bets,
    target_human_win_rate:
      typeof steering.target_human_win_rate === 'number'
        ? steering.target_human_win_rate
        : input.policy.target_human_win_rate,
    min_human_bets_before_bias: input.policy.min_human_bets_before_bias,
    max_human_payout_per_round: scaledMaxPayout,
    cooling_user_ids: risk.cooling_user_ids,
    jackpot_blocked_user_ids: risk.jackpot_blocked_user_ids,
    jackpot_multiplier_threshold: input.policy.jackpot_multiplier_threshold,
    high_jackpot_allow_rate: input.policy.high_jackpot_allow_rate * big_wins.rate,
    mid_jackpot_allow_rate: input.policy.mid_jackpot_allow_rate * big_wins.rate,
  });
};
