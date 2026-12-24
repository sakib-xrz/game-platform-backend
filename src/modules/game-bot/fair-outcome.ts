import { secureRandomBigIntBelow } from '@/utils/crypto-rng';
import type { BiasedBetStake, BiasedOption, PickBiasedWinnerResult } from './biased-outcome';
import {
  applyLimits,
  correctedRtp,
  drawOption,
  humanPayouts,
  tiltedChances,
  type PlanLimits,
} from './outcome-plan-picker';
import {
  applyUserProfitCaps,
  selectTableRtpView,
  type UserRoundWinRule,
} from './user-profit-cap';

/**
 * Fair outcome mode (pure maths, no database access).
 *
 * Every round is drawn from the game's own odds. Only two things change them:
 *
 * 1. Money limits. An option cannot win if it would push today's company
 *    loss in this game past the daily loss limit, or pay real players more
 *    than the round cap.
 * 2. A gentle tilt so the day's return to players settles on the target RTP
 *    (q_i ∝ weight_i × exp(λ × payout_i / stake), the same tilt plans use).
 *
 * The tilt only looks at what all real players together would be paid. It
 * never looks at who a player is, what they won before, or how many players
 * share the table, so every player at a table gets the same expected return.
 */

/** Making up for earlier rounds today never moves a round's target by more than this. */
export const FAIR_MAX_CORRECTION = 0.1;

type Random = (below: bigint) => { value: bigint; entropy_digest: string };

export type FairPick = PickBiasedWinnerResult & {
  /** What real players together are paid if this option wins. */
  payout: bigint;
  /** This round's return target after today's correction (1 = 100%). */
  target_rtp: number;
  /** True when a money limit or per-user profit cap removed at least one option. */
  limited: boolean;
  /** True when per-user monthly profit / micro-win rules removed at least one option. */
  user_limited?: boolean;
};

export const pickFairWinner = (input: {
  options: BiasedOption[];
  bets: BiasedBetStake[];
  /** Player RTP in basis points: 95% = 9500. */
  target_rtp_bps: number;
  /** Today's figures for this game, outside profit/loss plans. */
  today: { wagered: bigint; paid_out: bigint };
  limits: PlanLimits;
  /** Optional per-player monthly cap & micro-win rules. */
  user_rules?: ReadonlyMap<string, UserRoundWinRule>;
  /** Win style tilt (see `tiltedChances`); 0 = none. */
  shape?: number;
  random?: Random;
}): FairPick => {
  const { stake, payouts } = humanPayouts(input.options, input.bets);
  if (stake <= 0n) throw new Error('pickFairWinner needs at least one real-player bet');
  const { allowed: company_allowed, limited: company_limited } = applyLimits(payouts, stake, input.limits);
  const {
    allowed,
    log_penalties,
    user_limited,
  } = input.user_rules?.size
    ? applyUserProfitCaps(company_allowed, input.bets, input.user_rules)
    : { allowed: company_allowed, log_penalties: undefined, user_limited: false };

  const rtp_view = input.user_rules?.size
    ? selectTableRtpView(input.bets, input.user_rules, input.target_rtp_bps)
    : { rtp_bets: input.bets, effective_target_rtp_bps: input.target_rtp_bps, throttled_only: false };

  const allowed_options = allowed.map((entry) => entry.option);
  const { stake: rtp_stake, payouts: rtp_payouts } = humanPayouts(allowed_options, rtp_view.rtp_bets);
  const effective_today = rtp_view.throttled_only ? { wagered: 0n, paid_out: 0n } : input.today;
  const target_rtp = correctedRtp(rtp_view.effective_target_rtp_bps, effective_today, rtp_stake, FAIR_MAX_CORRECTION);
  const { chances } = tiltedChances(rtp_payouts, rtp_stake, target_rtp, input.shape ?? 0, log_penalties);
  const { item: picked, entropy_digest } = drawOption(rtp_payouts, chances, input.random ?? secureRandomBigIntBelow);
  const full_item = allowed.find((entry) => entry.option.id === picked.option.id) ?? allowed[0]!;

  return {
    option_id: full_item.option.id,
    algorithm_suffix: 'fair-v1',
    entropy_digest,
    payout: full_item.payout,
    target_rtp,
    limited: company_limited || user_limited,
    user_limited,
  };
};

/** Player RTP % from the admin config, as basis points kept to a sane range. */
export const rtpPctToBps = (pct: number): number => {
  if (!Number.isFinite(pct)) return 9_500;
  return Math.round(Math.min(100, Math.max(50, pct)) * 100);
};
