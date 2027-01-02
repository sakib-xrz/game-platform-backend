import prisma from '@/lib/prisma';
import { loadSpecialWinners } from '@/modules/special-rounds/special-round.results';
import { rankSpecialTopWinners, type SpecialWinnerAggregate, type WinningOptionPayout } from '@/modules/special-rounds/special-round.engine';
import { getActiveBotIds } from '@/modules/game-bot/bot-identity';
import type { GreedyTopWinner } from './greedy.types';

/**
 * A round's winning options with their own multipliers: one option for a
 * normal round, the whole winning group for a special round.
 */
export type GreedyLeaderboardTarget = {
  round_id: string;
  winners: WinningOptionPayout[];
  /** Special round: winning option ids whose multipliers are loaded here. */
  special_option_ids?: string[];
};

/** Fill in the winning group's own multipliers for special-round targets. */
const resolveSpecialTargets = async (
  targets: GreedyLeaderboardTarget[],
): Promise<GreedyLeaderboardTarget[]> => {
  const ids = [...new Set(targets.flatMap((target) => target.special_option_ids ?? []))];
  if (!ids.length) return targets;
  const winners = new Map((await loadSpecialWinners('greedy', ids)).map((winner) => [winner.option_id, winner]));
  return targets.map((target) =>
    target.special_option_ids
      ? { ...target, winners: target.special_option_ids.flatMap((id) => winners.get(id) ?? []) }
      : target,
  );
};

/**
 * Loads already-grouped winning stakes, then applies the shared pure ranking
 * rules. One query can decorate the current result and a page of history.
 * Bot users are excluded — the podium is humans only.
 */
export const getGreedyTopWinnersByRound = async (
  targets: GreedyLeaderboardTarget[],
): Promise<Map<string, GreedyTopWinner[]>> => {
  const unique_targets = await resolveSpecialTargets([
    ...new Map(
      targets.map((target) => [target.round_id, target]),
    ).values(),
  ]);
  const winners_by_round = new Map<string, GreedyTopWinner[]>();

  if (!unique_targets.length) return winners_by_round;

  const bot_ids = new Set(await getActiveBotIds());

  const aggregates = await prisma.greedyBet.groupBy({
    by: ['round_id', 'user_id', 'option_version_id'],
    where: {
      OR: unique_targets.flatMap((target) =>
        target.winners.length
          ? [{
              round_id: target.round_id,
              option_version_id: { in: target.winners.map((winner) => winner.option_id) },
            }]
          : [],
      ),
      ...(bot_ids.size
        ? { user_id: { notIn: [...bot_ids] } }
        : {}),
    },
    _sum: { amount: true },
    _count: { _all: true },
    _min: { accepted_at: true },
  });

  const aggregates_by_round = new Map<string, SpecialWinnerAggregate[]>();
  for (const aggregate of aggregates) {
    if (
      aggregate._sum.amount === null ||
      aggregate._min.accepted_at === null ||
      bot_ids.has(aggregate.user_id)
    ) {
      continue;
    }
    const round_aggregates = aggregates_by_round.get(aggregate.round_id) ?? [];
    round_aggregates.push({
      user_id: aggregate.user_id,
      option_id: aggregate.option_version_id,
      stake: aggregate._sum.amount,
      bet_count: aggregate._count._all,
      first_bet_at: aggregate._min.accepted_at,
    });
    aggregates_by_round.set(aggregate.round_id, round_aggregates);
  }

  // Each player's payout is summed over every winning option at its own
  // multiplier, then ranked with the usual tie-breaks.
  for (const target of unique_targets) {
    winners_by_round.set(
      target.round_id,
      rankSpecialTopWinners(aggregates_by_round.get(target.round_id) ?? [], target.winners, 3, target.round_id),
    );
  }

  return winners_by_round;
};
