import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getGreedyTopWinnersByRound } from '@/modules/greedy/greedy.leaderboard';

const mocks = vi.hoisted(() => ({
  groupBy: vi.fn(),
  warmHumanIdentities: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  default: {
    greedyBet: {
      groupBy: mocks.groupBy,
    },
  },
}));

vi.mock('@/modules/game-bot/bot-identity', () => ({
  warmHumanIdentities: mocks.warmHumanIdentities,
  resolveGameIdentitySync: (user_id: string, roundId?: string) => ({
    display_name: user_id === 'gbot-greedy-01' ? `Sohana (${roundId})` : 'মোঃসায়েম',
    avatar_url: null,
  }),
}));

describe('getGreedyTopWinnersByRound', () => {
  beforeEach(() => {
    mocks.groupBy.mockReset();
    mocks.warmHumanIdentities.mockReset();
  });

  it('includes all winning participants uniformly with their resolved round names', async () => {
    mocks.groupBy.mockResolvedValue([
      {
        round_id: 'round-1',
        user_id: 'gbot-greedy-01',
        option_version_id: 'opt-tomato',
        _sum: { amount: 50_000n },
        _count: { _all: 2 },
        _min: { accepted_at: new Date(1_000) },
      },
      {
        round_id: 'round-1',
        user_id: 'human-winner',
        option_version_id: 'opt-tomato',
        _sum: { amount: 3_000n },
        _count: { _all: 1 },
        _min: { accepted_at: new Date(2_000) },
      },
    ]);

    const winners_by_round = await getGreedyTopWinnersByRound([
      {
        round_id: 'round-1',
        winners: [{ option_id: 'opt-tomato', payout_numerator: 5n, payout_denominator: 1n }],
      },
    ]);

    expect(mocks.warmHumanIdentities).toHaveBeenCalledWith(['gbot-greedy-01', 'human-winner']);
    const podium = winners_by_round.get('round-1') ?? [];
    expect(podium).toEqual([
      expect.objectContaining({
        rank: 1,
        user_id: 'gbot-greedy-01',
        display_name: 'Sohana (round-1)',
        winning_stake: '50000',
        total_payout: '250000',
      }),
      expect.objectContaining({
        rank: 2,
        user_id: 'human-winner',
        display_name: 'মোঃসায়েম',
        winning_stake: '3000',
        total_payout: '15000',
      }),
    ]);
  });
});
