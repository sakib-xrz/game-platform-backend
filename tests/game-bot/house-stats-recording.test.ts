import { describe, expect, it, vi } from 'vitest';
import { recordSettledRoundFinancials } from '@/modules/game-bot/profit-steering.service';

vi.mock('@/modules/game-bot/bot-identity', () => ({
  isBotUserIdSync: (id: string) => id.startsWith('gbot_'),
}));

type SqlLike = { sql?: string; strings?: string[]; values?: unknown[] };
const sqlText = (query: SqlLike): string => query.sql ?? (query.strings ?? []).join('?');

const fakeTx = (inserted: boolean[]) => {
  const player_queries: SqlLike[] = [];
  const house_queries: SqlLike[] = [];
  const risk_upserts: any[] = [];
  const tx = {
    $queryRaw: vi.fn(async (query: SqlLike) => {
      player_queries.push(query);
      return [{ inserted: inserted.shift() ?? false }];
    }),
    $executeRaw: vi.fn(async (query: SqlLike) => {
      house_queries.push(query);
      return 1;
    }),
    // No active win targets in these scenarios.
    playerWinTarget: { findFirst: vi.fn(async () => null) },
    // ...and these rounds do not belong to a profit/loss plan.
    houseOutcomePlanRound: { findUnique: vi.fn(async () => null) },
    gamePlayerRiskState: {
      upsert: vi.fn(async (args: any) => {
        risk_upserts.push(args);
        return {};
      }),
    },
  };
  return { tx: tx as any, player_queries, house_queries, risk_upserts };
};

describe('recordSettledRoundFinancials', () => {
  it('uses atomic increments for player, house and risk stats', async () => {
    const { tx, player_queries, house_queries, risk_upserts } = fakeTx([true]);

    await recordSettledRoundFinancials(
      { game_code: 'greedy', round_id: 'r1', human_bets: [{ user_id: 'u1', stake: 1000n, payout: 300n, bet_count: 3 }] },
      tx,
    );

    expect(player_queries).toHaveLength(1);
    expect(sqlText(player_queries[0]!)).toContain('ON CONFLICT (user_id, game_code, stat_date) DO UPDATE');
    expect(sqlText(player_queries[0]!)).toContain('t.total_wagered + EXCLUDED.total_wagered');

    expect(house_queries).toHaveLength(1);
    const house_sql = sqlText(house_queries[0]!);
    expect(house_sql).toContain('ON CONFLICT (game_code, stat_date) DO UPDATE');
    expect(house_queries[0]!.values).toContain('greedy');
    expect(house_queries[0]!.values).not.toContain('all');
    // total_bets = 3, new players = 1
    expect(house_queries[0]!.values).toContain(3);
    expect(house_queries[0]!.values).toContain(1);

    expect(risk_upserts[0].update).toEqual({
      lifetime_wagered: { increment: 1000n },
      lifetime_payout: { increment: 300n },
      lifetime_net_profit: { increment: -700n },
    });
  });

  it('counts a player only once per day and merges repeated entries', async () => {
    const { tx, player_queries, house_queries } = fakeTx([false]);

    await recordSettledRoundFinancials(
      {
        game_code: 'lucky-77',
        round_id: 'r2',
        human_bets: [
          { user_id: 'u1', stake: 100n, payout: 0n },
          { user_id: 'u1', stake: 200n, payout: 0n },
        ],
      },
      tx,
    );

    expect(player_queries).toHaveLength(1);
    const values = house_queries[0]!.values ?? [];
    expect(values).toContain(300n); // merged stake
    expect(values).toContain(2); // two bets
    expect(values).toContain(0); // player already counted today
  });

  it('ignores bot bets entirely', async () => {
    const { tx, player_queries, house_queries } = fakeTx([]);

    await recordSettledRoundFinancials(
      { game_code: 'greedy', round_id: 'r3', human_bets: [{ user_id: 'gbot_abc', stake: 100n, payout: 0n }] },
      tx,
    );

    expect(player_queries).toHaveLength(0);
    expect(house_queries).toHaveLength(0);
  });
});
