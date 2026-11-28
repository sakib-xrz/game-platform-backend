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
import {
  BIG_WINS_MULTIPLIER,
  evaluateHouseProfitSteering,
} from '@/modules/game-bot/profit-steering.service';

type SelectInput = {
  options: BiasedOption[];
  bets: BiasedBetStake[];
  policy: GameBotPolicyConfig;
  game_code?: string;
};

export const selectRoundWinner = async (
  input: SelectInput,
): Promise<PickBiasedWinnerResult> => {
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

  const effectiveMaxPayout =
    steering.max_allowed_human_payout > 0n
      ? (input.policy.max_human_payout_per_round
          ? (steering.max_allowed_human_payout < input.policy.max_human_payout_per_round
              ? steering.max_allowed_human_payout
              : input.policy.max_human_payout_per_round)
          : steering.max_allowed_human_payout)
      : input.policy.max_human_payout_per_round;

  // big_wins_mode scales how generous jackpots and the round payout cap are.
  const big_wins = BIG_WINS_MULTIPLIER[steering.big_wins_mode] ?? BIG_WINS_MULTIPLIER.balanced;
  const scaledMaxPayout =
    effectiveMaxPayout > 0n
      ? (effectiveMaxPayout * big_wins.numerator) / big_wins.denominator
      : effectiveMaxPayout;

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
