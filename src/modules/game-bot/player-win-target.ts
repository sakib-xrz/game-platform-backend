import type { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { logger } from '@/utils/logger';
import { secureRandomBigIntBelow } from '@/utils/crypto-rng';
import type { BiasedBetStake, BiasedOption, PickBiasedWinnerResult } from './biased-outcome';

/**
 * "Let this player win back N coins": an admin sets a target for one real
 * player; while it is active, rounds that player bets in are steered so one
 * of the player's picks wins (with win_chance_pct probability per round),
 * until the player's net winnings since the target started reach the target.
 *
 * Net = payout − stake, counted per settled round, so a round the player
 * loses moves the target further away. The daily loss circuit breaker still
 * wins over a target (checked by the caller).
 */

export const WIN_TARGET_STATUS = { active: 'active', completed: 'completed', cancelled: 'cancelled' } as const;
export const WIN_TARGET_GAMES = ['all', 'greedy', 'greedy-classic', 'lucky-77', 'teen-patti'] as const;
export type WinTargetGame = (typeof WIN_TARGET_GAMES)[number];

export type ActiveWinTarget = {
  id: string;
  user_id: string;
  /** Coins still to win (target − won so far), always > 0. */
  remaining: bigint;
  win_chance_pct: number;
};

/** Active targets for the players in a round that apply to this game. */
export const loadActiveWinTargets = async (user_ids: string[], game_code: string): Promise<ActiveWinTarget[]> => {
  const ids = [...new Set(user_ids)];
  if (!ids.length) return [];
  const rows = await prisma.playerWinTarget.findMany({
    where: { status: WIN_TARGET_STATUS.active, user_id: { in: ids }, game_code: { in: ['all', game_code] } },
    select: { id: true, user_id: true, target_coins: true, won_coins: true, win_chance_pct: true },
  });
  return rows
    .map((row) => ({ id: row.id, user_id: row.user_id, remaining: row.target_coins - row.won_coins, win_chance_pct: row.win_chance_pct }))
    .filter((row) => row.remaining > 0n);
};

const payoutOf = (amount: bigint, option: BiasedOption) =>
  option.payout_denominator > 0n ? (amount * option.payout_numerator) / option.payout_denominator : 0n;

/** The player's net result (payout − all their stakes this round) if `option` wins. */
export const playerNetIfWins = (user_id: string, option: BiasedOption, bets: BiasedBetStake[]): bigint => {
  let stake_total = 0n;
  let stake_on_option = 0n;
  for (const bet of bets) {
    if (bet.user_id !== user_id) continue;
    stake_total += bet.amount;
    if (bet.option_id === option.id) stake_on_option += bet.amount;
  }
  return payoutOf(stake_on_option, option) - stake_total;
};

/** Coins every real player together would be paid if `option` wins. */
const humanPayoutIfWins = (option: BiasedOption, bets: BiasedBetStake[]) =>
  bets.reduce((sum, bet) => (!bet.is_bot && bet.option_id === option.id ? sum + payoutOf(bet.amount, option) : sum), 0n);

const roll = (below: bigint) => secureRandomBigIntBelow(below);

/**
 * Picks a winning option that gives a targeted player a net win, or null when
 * no target applies this round (chance roll missed, or every winning pick
 * would overshoot the remaining target by more than 2×).
 */
export const pickTargetWinner = (
  options: BiasedOption[],
  bets: BiasedBetStake[],
  targets: ActiveWinTarget[],
): (PickBiasedWinnerResult & { target_id: string; user_id: string }) | null => {
  const ordered = [...targets].sort((a, b) => (b.remaining > a.remaining ? 1 : b.remaining < a.remaining ? -1 : 0));
  const entropy: string[] = [];
  for (const target of ordered) {
    const chance = roll(100n);
    entropy.push(chance.entropy_digest);
    if (Number(chance.value) >= Math.max(0, Math.min(100, target.win_chance_pct))) continue;

    const winning = options
      .map((option) => ({ option, net: playerNetIfWins(target.user_id, option, bets) }))
      .filter((item) => item.net > 0n);
    if (!winning.length) continue;

    // Prefer wins that fit inside what is left; else the smallest win if it is not a big overshoot.
    let pool = winning.filter((item) => item.net <= target.remaining);
    if (!pool.length) {
      const smallest = winning.reduce((min, item) => (item.net < min.net ? item : min));
      if (smallest.net > target.remaining * 2n) continue;
      pool = [smallest];
    }
    // Among those, cost the company least: lowest total payout to all real players.
    const cheapest = pool.reduce((min, item) => {
      const cost = humanPayoutIfWins(item.option, bets);
      return cost < min ? cost : min;
    }, humanPayoutIfWins(pool[0]!.option, bets));
    const finalists = pool.filter((item) => humanPayoutIfWins(item.option, bets) === cheapest);
    const pick = roll(BigInt(finalists.length));
    entropy.push(pick.entropy_digest);
    const winner = finalists[Number(pick.value)]!.option;
    return { option_id: winner.id, algorithm_suffix: 'biased-v4', entropy_digest: entropy.join('|'), target_id: target.id, user_id: target.user_id };
  }
  return null;
};

/**
 * Settlement hook: adds one settled round's net result to the player's
 * active target and completes it once reached. Runs in the settlement tx.
 */
export const recordWinTargetProgress = async (
  tx: Prisma.TransactionClient | typeof prisma,
  input: { user_id: string; game_code: string; stake: bigint; payout: bigint },
): Promise<void> => {
  const target = await tx.playerWinTarget.findFirst({
    where: { user_id: input.user_id, status: WIN_TARGET_STATUS.active, game_code: { in: ['all', input.game_code] } },
    select: { id: true, target_coins: true, won_coins: true },
  });
  if (!target) return;
  const net = input.payout - input.stake;
  const won_coins = target.won_coins + net;
  const done = won_coins >= target.target_coins;
  await tx.playerWinTarget.update({
    where: { id: target.id },
    data: {
      won_coins,
      rounds_played: { increment: 1 },
      rounds_won: { increment: net > 0n ? 1 : 0 },
      ...(done ? { status: WIN_TARGET_STATUS.completed, ended_at: new Date() } : {}),
    },
  });
  if (done) logger.info('player_win_target_completed', { target_id: target.id, user_id: input.user_id, won_coins: won_coins.toString() });
};
