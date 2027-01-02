/**
 * Pure special-round rules shared by Greedy and Monk Wheel: per-round
 * probability, the single draw, payout allocation, top winners and the added
 * return each special gives an option. No database or clock access here.
 */
import { calculatePayout, compareGreedyWinnerRankings } from '@/modules/greedy/greedy.utils';
import { resolveGameIdentitySync } from '@/modules/game-bot/bot-identity';
import { sha256 } from '@/utils/hash';
import type { GreedyTopWinner } from '@/modules/greedy/greedy.types';

/** Probabilities are integers in parts per billion, so the draw is exact. */
export const PPB = 1_000_000_000;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Chance of one special type in one round: expected per day / rounds per day. */
export const perRoundProbabilityPpb = (expected_per_day: number, rounds_per_day: number): number => {
  if (!(expected_per_day > 0) || !(rounds_per_day > 0)) return 0;
  return Math.min(PPB, Math.max(0, Math.round((expected_per_day / rounds_per_day) * PPB)));
};

export type SpecialTypeChance = { type: string; probability_ppb: number };

/**
 * One draw per round, split by the types' probabilities: roll < p1 is the
 * first type, p1 <= roll < p1+p2 the second, anything else a normal round.
 * A round therefore can never be two specials. `roll` must be uniform in [0, PPB).
 */
export const drawSpecialType = (chances: readonly SpecialTypeChance[], roll: number): string | null => {
  if (!Number.isInteger(roll) || roll < 0 || roll >= PPB) throw new Error('Special round roll out of range');
  const total = chances.reduce((sum, item) => sum + item.probability_ppb, 0);
  if (total > PPB) throw new Error('Special round probabilities add up to more than 100%');
  let edge = 0;
  for (const chance of chances) {
    if (chance.probability_ppb <= 0) continue;
    edge += chance.probability_ppb;
    if (roll < edge) return chance.type;
  }
  return null;
};

export type RoundsPerDayEstimate = {
  rounds_per_day: number;
  cycle_ms: number;
  source: 'observed' | 'config';
  samples: number;
};

/**
 * Rounds per day from the real round cycle: the median gap between
 * consecutive round starts (pauses and outages do not stretch a median),
 * falling back to the config's phase durations when there is little history.
 */
export const estimateRoundsPerDay = (
  round_starts_ms: readonly number[],
  fallback_cycle_ms: number,
  min_samples: number,
): RoundsPerDayEstimate => {
  const sorted = [...round_starts_ms].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let index = 1; index < sorted.length; index += 1) {
    const gap = sorted[index]! - sorted[index - 1]!;
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length >= min_samples) {
    gaps.sort((a, b) => a - b);
    const middle = Math.floor(gaps.length / 2);
    const median = gaps.length % 2 ? gaps[middle]! : (gaps[middle - 1]! + gaps[middle]!) / 2;
    if (median > 0) {
      return { rounds_per_day: DAY_MS / median, cycle_ms: Math.round(median), source: 'observed', samples: gaps.length };
    }
  }
  const cycle = Math.max(1, fallback_cycle_ms);
  return { rounds_per_day: DAY_MS / cycle, cycle_ms: cycle, source: 'config', samples: gaps.length };
};

/** Extra return a special adds to a bet on one option, as % of the stake: p × multiplier. */
export const addedRtpPct = (probability_ppb: number, payout_numerator: bigint, payout_denominator: bigint): number =>
  (probability_ppb / PPB) * (Number(payout_numerator) / Number(payout_denominator)) * 100;

/** The value the audit hash uses in place of a single winning option id. */
export const specialWinnerToken = (special_type: string, option_ids: readonly string[]): string =>
  `special:${special_type}:${[...option_ids].sort().join(',')}`;

/** Digest stored as the result's entropy: ties the roll, chance and source to the round. */
export const specialEntropyDigest = (input: {
  round_id: string;
  special_type: string;
  probability_ppb: number;
  roll_entropy_digest: string;
  source: 'random' | 'manual';
}): string =>
  sha256(['special-v1', input.round_id, input.special_type, input.probability_ppb, input.source, input.roll_entropy_digest].join('|'));

export type WinningOptionPayout = {
  option_id: string;
  payout_numerator: bigint;
  payout_denominator: bigint;
};

export type SpecialSettlementBet = {
  id: string;
  option_version_id: string;
  amount: bigint;
  accepted_at: Date;
};

export type SpecialPayoutAllocation = {
  winning_bet_ids: Set<string>;
  total_winning_stake: bigint;
  total_payout: bigint;
  payout_by_bet: Map<string, bigint>;
};

const byAcceptedThenId = (left: SpecialSettlementBet, right: SpecialSettlementBet): number => {
  const difference = left.accepted_at.getTime() - right.accepted_at.getTime();
  if (difference !== 0) return difference;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
};

/**
 * Pays every bet whose option is in the winning group at that option's own
 * multiplier. Per option the payout is computed once on the player's total
 * stake (exactly as a normal round), then spread over the bets so the rows
 * always add up to the wallet credit. Bets outside the group lose.
 */
export const allocateSpecialRoundPayouts = (
  bets: readonly SpecialSettlementBet[],
  winners: readonly WinningOptionPayout[],
): SpecialPayoutAllocation => {
  const winner_by_option = new Map(winners.map((item) => [item.option_id, item]));
  const by_option = new Map<string, SpecialSettlementBet[]>();
  for (const bet of bets) {
    if (!winner_by_option.has(bet.option_version_id)) continue;
    const list = by_option.get(bet.option_version_id) ?? [];
    list.push(bet);
    by_option.set(bet.option_version_id, list);
  }

  const payout_by_bet = new Map<string, bigint>();
  const winning_bet_ids = new Set<string>();
  let total_winning_stake = 0n;
  let total_payout = 0n;

  for (const [option_id, option_bets] of by_option) {
    const winner = winner_by_option.get(option_id)!;
    const ordered = [...option_bets].sort(byAcceptedThenId);
    const stake = ordered.reduce((sum, bet) => sum + bet.amount, 0n);
    const option_payout = calculatePayout(stake, winner.payout_numerator, winner.payout_denominator);
    let allocated = 0n;
    for (const bet of ordered) {
      const payout = calculatePayout(bet.amount, winner.payout_numerator, winner.payout_denominator);
      payout_by_bet.set(bet.id, payout);
      allocated += payout;
      winning_bet_ids.add(bet.id);
    }
    let remainder = option_payout - allocated;
    if (remainder < 0n) throw new Error('Special payout is below allocated settlements');
    for (const bet of ordered) {
      if (remainder === 0n) break;
      payout_by_bet.set(bet.id, (payout_by_bet.get(bet.id) ?? 0n) + 1n);
      remainder -= 1n;
    }
    total_winning_stake += stake;
    total_payout += option_payout;
  }

  return { winning_bet_ids, total_winning_stake, total_payout, payout_by_bet };
};

export type SpecialWinnerAggregate = {
  user_id: string;
  option_id: string;
  stake: bigint;
  bet_count: number;
  first_bet_at: Date;
};

/** Top players of a special round: total gross payout across the whole winning group. */
export const rankSpecialTopWinners = (
  aggregates: readonly SpecialWinnerAggregate[],
  winners: readonly WinningOptionPayout[],
  limit = 3,
  roundId?: string,
): GreedyTopWinner[] => {
  const winner_by_option = new Map(winners.map((item) => [item.option_id, item]));
  const users = new Map<string, { user_id: string; winning_stake: bigint; bet_count: number; first_bet_at: Date; total_payout: bigint }>();
  for (const row of aggregates) {
    const winner = winner_by_option.get(row.option_id);
    if (!winner) continue;
    const payout = calculatePayout(row.stake, winner.payout_numerator, winner.payout_denominator);
    const current = users.get(row.user_id);
    if (current) {
      current.winning_stake += row.stake;
      current.bet_count += row.bet_count;
      current.total_payout += payout;
      if (row.first_bet_at < current.first_bet_at) current.first_bet_at = row.first_bet_at;
    } else {
      users.set(row.user_id, { user_id: row.user_id, winning_stake: row.stake, bet_count: row.bet_count, first_bet_at: row.first_bet_at, total_payout: payout });
    }
  }
  return [...users.values()]
    .sort(compareGreedyWinnerRankings)
    .slice(0, Math.max(0, limit))
    .map((winner, index) => {
      const identity = resolveGameIdentitySync(winner.user_id, roundId, winner.first_bet_at);
      return {
        rank: index + 1,
        user_id: winner.user_id,
        display_name: identity.display_name,
        avatar_url: identity.avatar_url,
        winning_stake: winner.winning_stake.toString(),
        bet_count: winner.bet_count,
        total_payout: winner.total_payout.toString(),
        first_bet_at: winner.first_bet_at.toISOString(),
      };
    });
};
