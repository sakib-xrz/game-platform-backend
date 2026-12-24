import { secureRandomBigIntBelow } from '@/utils/crypto-rng';
import type { BiasedBetStake, BiasedOption } from './biased-outcome';

/**
 * Pure maths for company profit/loss plans (no database access).
 *
 * 1. Money limits first: options that could break the plan budget, today's
 *    loss limit or the round payout cap are removed.
 * 2. Among what is left, option chances are tilted so the *expected* payout
 *    to real players equals the target. The tilt keeps the natural odds as
 *    much as possible: q_i ∝ weight_i × exp(λ × payout_i / stake).
 */

const BPS = 10_000n;
/** Payout ÷ stake is kept to 9 decimals when it leaves BigInt. */
const RATIO_SCALE = 1_000_000_000n;
/** Probabilities become integer weights out of roughly this much. */
const SAMPLE_SCALE = 1e12;
const EPSILON = 1e-9;
/** A shortfall is made up over about this many rounds of the current size. */
const CORRECTION_ROUNDS = 20n;
/** The correction never moves a round's target return by more than this. */
export const MAX_CORRECTION = 0.25;

export type PlanDirection = 'profit' | 'loss';

/** Return to players, in basis points: 10% profit = 9000, 10% loss = 11000. */
export const targetRtpBps = (direction: PlanDirection, target_bps: number): number =>
  direction === 'loss' ? 10_000 + target_bps : 10_000 - target_bps;

export type OptionPayout = { option: BiasedOption; payout: bigint };

/** What real players together bet, and would be paid for each winning option. */
export const humanPayouts = (
  options: BiasedOption[],
  bets: BiasedBetStake[],
): { stake: bigint; payouts: OptionPayout[] } => {
  const by_option = new Map<string, bigint>();
  let stake = 0n;
  for (const bet of bets) {
    if (bet.is_bot) continue;
    stake += bet.amount;
    by_option.set(bet.option_id, (by_option.get(bet.option_id) ?? 0n) + bet.amount);
  }
  const payouts = options.map((option) => {
    if (option.payout_denominator <= 0n) throw new Error(`Option ${option.id} has an invalid payout`);
    // One rounding on the total is never below the sum of per-bet roundings,
    // so this can only over-state what will really be paid.
    return { option, payout: ((by_option.get(option.id) ?? 0n) * option.payout_numerator) / option.payout_denominator };
  });
  return { stake, payouts };
};

/**
 * True when Σ(1 / multiplier) ≥ 1. Then, however players spread their bets,
 * at least one option pays back no more than they staked, so a plan can
 * always stop losing.
 */
export const canAlwaysAvoidLoss = (options: Array<Pick<BiasedOption, 'payout_numerator' | 'payout_denominator'>>): boolean => {
  if (!options.length || options.some((o) => o.payout_numerator <= 0n || o.payout_denominator <= 0n)) return false;
  // Σ(d_i / n_i) ≥ 1 in exact arithmetic.
  const product = options.reduce((total, o) => total * o.payout_numerator, 1n);
  const sum = options.reduce((total, o) => total + (product / o.payout_numerator) * o.payout_denominator, 0n);
  return sum >= product;
};

export type PlanLimits = {
  /** Net coins the company may still lose on this plan; null = no plan budget. */
  budget_room: bigint | null;
  /** Net coins the company may still lose today. */
  daily_room: bigint;
  /** Most real players may be paid in one round; 0 = no cap. */
  round_cap: bigint;
};

/** Net loss this round may cause at most (never below zero). */
export const lossRoom = (limits: Pick<PlanLimits, 'budget_room' | 'daily_room'>): bigint => {
  const room = limits.budget_room === null || limits.daily_room < limits.budget_room ? limits.daily_room : limits.budget_room;
  return room > 0n ? room : 0n;
};

const lowestPayout = (items: OptionPayout[]): OptionPayout[] => {
  const lowest = items.reduce((min, item) => (item.payout < min ? item.payout : min), items[0]!.payout);
  return items.filter((item) => item.payout === lowest);
};

/** Options that respect the money limits; the cheapest ones if none do. */
export const applyLimits = (
  payouts: OptionPayout[],
  stake: bigint,
  limits: PlanLimits,
): { allowed: OptionPayout[]; limited: boolean } => {
  if (!payouts.length) throw new Error('No winner options configured');
  const max_payout = stake + lossRoom(limits);
  const affordable = payouts.filter((item) => item.payout <= max_payout);
  if (!affordable.length) return { allowed: lowestPayout(payouts), limited: true };
  const capped = limits.round_cap > 0n ? affordable.filter((item) => item.payout <= limits.round_cap) : affordable;
  const allowed = capped.length ? capped : lowestPayout(affordable);
  return { allowed, limited: allowed.length < payouts.length };
};

/** This round's target return, nudged to make up what earlier plan rounds missed. */
export const correctedRtp = (
  target_rtp_bps: number,
  totals: { wagered: bigint; paid_out: bigint },
  stake: bigint,
  max_correction: number = MAX_CORRECTION,
): number => {
  const target = target_rtp_bps / 10_000;
  if (stake <= 0n) return target;
  const missing_scaled = totals.wagered * BigInt(target_rtp_bps) - totals.paid_out * BPS;
  const raw = Number((missing_scaled * RATIO_SCALE) / (BPS * CORRECTION_ROUNDS * stake)) / Number(RATIO_SCALE);
  const correction = Math.min(max_correction, Math.max(-max_correction, raw));
  return Math.max(0, target + correction);
};

/**
 * Chance of each option so that the average payout ÷ stake equals `rtp`.
 *
 * `shape` changes how spread out the payouts are at that same average:
 * positive favours rounds that pay close to `rtp` (frequent small wins),
 * negative favours the extremes (rarer, bigger wins). It is a quadratic
 * tilt scaled to the spread of these options, so its effect is bounded by
 * a factor of e^|shape| on any option's weight. 0 = the plain tilt.
 */
export const tiltedChances = (
  items: OptionPayout[],
  stake: bigint,
  rtp: number,
  shape = 0,
  log_penalties?: readonly number[],
): { chances: number[]; reachable: boolean } => {
  if (!items.length || stake <= 0n) throw new Error('Nothing to choose from');
  const ratios = items.map((item) => Number((item.payout * RATIO_SCALE) / stake) / Number(RATIO_SCALE));
  const min = Math.min(...ratios);
  const max = Math.max(...ratios);
  const span = Math.max(max - min, 1);
  const log_weights = items.map((item, i) => {
    const base = Math.log(Number(item.option.probability_weight > 0n ? item.option.probability_weight : 1n)) - (log_penalties?.[i] ?? 0);
    return shape ? base - (shape * (ratios[i]! - rtp) ** 2) / span ** 2 : base;
  });

  const chancesFor = (lambda: number, include: (ratio: number) => boolean = () => true): number[] => {
    const logs = ratios.map((ratio, i) => (include(ratio) ? log_weights[i]! + lambda * ratio : Number.NEGATIVE_INFINITY));
    const top = Math.max(...logs);
    const raw = logs.map((value) => Math.exp(value - top));
    const total = raw.reduce((sum, value) => sum + value, 0);
    return raw.map((value) => value / total);
  };

  // Outside (or exactly at the edge of) what these bets allow: nearest edge.
  if (rtp >= max - EPSILON) return { chances: chancesFor(0, (r) => r >= max - EPSILON), reachable: rtp <= max + EPSILON };
  if (rtp <= min + EPSILON) return { chances: chancesFor(0, (r) => r <= min + EPSILON), reachable: rtp >= min - EPSILON };

  const meanFor = (lambda: number) => chancesFor(lambda).reduce((sum, chance, i) => sum + chance * ratios[i]!, 0);
  let low = -1;
  let high = 1;
  for (let i = 0; i < 80 && meanFor(low) > rtp; i += 1) low *= 2;
  for (let i = 0; i < 80 && meanFor(high) < rtp; i += 1) high *= 2;
  for (let i = 0; i < 100; i += 1) {
    const middle = (low + high) / 2;
    if (meanFor(middle) < rtp) low = middle;
    else high = middle;
  }
  return { chances: chancesFor((low + high) / 2), reachable: true };
};

type Random = (below: bigint) => { value: bigint; entropy_digest: string };

/** Draw one option using the given chances. */
export const drawOption = (
  items: OptionPayout[],
  chances: number[],
  random: Random = secureRandomBigIntBelow,
): { item: OptionPayout; entropy_digest: string } => {
  const weights = chances.map((chance) => BigInt(Math.round(chance * SAMPLE_SCALE)));
  const total = weights.reduce((sum, weight) => sum + weight, 0n);
  const roll = random(total);
  let cursor = 0n;
  for (let i = 0; i < items.length; i += 1) {
    cursor += weights[i]!;
    if (roll.value < cursor) return { item: items[i]!, entropy_digest: roll.entropy_digest };
  }
  throw new Error('Plan draw did not select an option');
};

export type PlanPick = {
  option_id: string;
  entropy_digest: string;
  payout: bigint;
  target_rtp: number;
};

/** Choose the winner among options that already passed the money limits. */
export const pickPlanWinner = (input: {
  allowed: OptionPayout[];
  stake: bigint;
  target_rtp_bps: number;
  totals: { wagered: bigint; paid_out: bigint };
  log_penalties?: readonly number[];
  random?: Random;
}): PlanPick => {
  const target_rtp = correctedRtp(input.target_rtp_bps, input.totals, input.stake);
  const { chances } = tiltedChances(input.allowed, input.stake, target_rtp, 0, input.log_penalties);
  const { item, entropy_digest } = drawOption(input.allowed, chances, input.random);
  return { option_id: item.option.id, entropy_digest, payout: item.payout, target_rtp };
};

/** Could these options return the plan's own target (before any correction)? */
export const isTargetReachable = (items: OptionPayout[], stake: bigint, target_rtp_bps: number): boolean => {
  const wanted = stake * BigInt(target_rtp_bps);
  return items.some((item) => item.payout * BPS >= wanted) && items.some((item) => item.payout * BPS <= wanted);
};
