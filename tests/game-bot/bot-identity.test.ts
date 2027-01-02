import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isBotUserIdSync,
  refreshBotIdentityCache,
  resolveGameIdentitySync,
  warmBotNames,
} from '@/modules/game-bot/bot-identity';

const mocks = vi.hoisted(() => ({
  gameBotFindMany: vi.fn(),
  gameBotNameFindMany: vi.fn(),
  isReady: false,
  sMembers: vi.fn(),
  hGetAll: vi.fn(),
  del: vi.fn(),
  sAdd: vi.fn(),
  expire: vi.fn(),
  hSet: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  default: {
    gameBot: {
      findMany: mocks.gameBotFindMany,
    },
    gameBotName: {
      findMany: mocks.gameBotNameFindMany,
    },
  },
}));

vi.mock('@/infrastructure/redis/redis.client', () => ({
  redisClient: {
    get isReady() {
      return mocks.isReady;
    },
    sMembers: mocks.sMembers,
    hGetAll: mocks.hGetAll,
    del: mocks.del,
    sAdd: mocks.sAdd,
    expire: mocks.expire,
    hSet: mocks.hSet,
  },
}));

describe('bot-identity', () => {
  beforeEach(async () => {
    mocks.gameBotFindMany.mockReset();
    mocks.gameBotNameFindMany.mockReset();
    mocks.sMembers.mockReset();
    mocks.hGetAll.mockReset();
    mocks.del.mockReset();
    mocks.sAdd.mockReset();
    mocks.expire.mockReset();
    mocks.hSet.mockReset();
    mocks.isReady = false;
    mocks.gameBotFindMany.mockResolvedValue([]);
    mocks.gameBotNameFindMany.mockResolvedValue([]);
    await warmBotNames();
    await refreshBotIdentityCache();
  });

  it('masks human user ids in public snapshots', () => {
    expect(resolveGameIdentitySync('player-abc123')).toEqual({
      display_name: 'Player abc123',
      avatar_url: null,
    });
  });

  it('does not treat arbitrary ids as bots without cache data', () => {
    expect(isBotUserIdSync('gbot-greedy-01-aarav')).toBe(false);
  });

  it('marks seeded bots as bots after refreshBotIdentityCache', async () => {
    mocks.gameBotFindMany.mockResolvedValue([
      {
        id: 'gbot-greedy-01-aarav',
        display_name: 'Aarav',
        avatar_url: null,
        persona_seed: 1,
        game_code: 'GREEDY',
      },
    ]);

    await refreshBotIdentityCache();

    expect(isBotUserIdSync('gbot-greedy-01-aarav')).toBe(true);
    expect(isBotUserIdSync('human-player')).toBe(false);
    expect(resolveGameIdentitySync('gbot-greedy-01-aarav')).toEqual({
      display_name: 'Aarav',
      avatar_url: null,
    });
  });

  it('uses game_bot_names per round without any bot label or prefix', async () => {
    const importedAt = new Date('2027-01-01T00:00:00Z');
    const pool = Array.from({ length: 500 }, (_, index) => ({
      slot: index + 1,
      imported_at: importedAt,
      name: `PlayerName ${String.fromCharCode(65 + Math.floor(index / 26), 65 + (index % 26))}`,
    }));
    mocks.gameBotNameFindMany.mockResolvedValue(pool);
    mocks.gameBotFindMany.mockResolvedValue([
      {
        id: 'gbot-greedy-01',
        display_name: 'Aarav',
        avatar_url: null,
        persona_seed: 1,
        game_code: 'GREEDY',
      },
    ]);

    await warmBotNames();
    await refreshBotIdentityCache();

    const resolved = resolveGameIdentitySync(
      'gbot-greedy-01',
      'round-xyz',
      new Date('2027-01-02T00:00:00Z'),
    );
    expect(resolved.display_name).toBeTruthy();
    expect(resolved.display_name).not.toMatch(/bot/i);
    expect(pool.some((row) => row.name === resolved.display_name)).toBe(true);
  });

  it('never reuses the same bot name across the 4 games at the same time', async () => {
    const importedAt = new Date('2027-01-01T00:00:00Z');
    const pool = Array.from({ length: 500 }, (_, index) => ({
      slot: index + 1,
      imported_at: importedAt,
      name: `PlayerName ${String.fromCharCode(65 + Math.floor(index / 26), 65 + (index % 26))}`,
    }));
    const games = ['GREEDY', 'GREEDY_CLASSIC', 'TEEN_PATTI', 'LUCKY_77'] as const;
    const bots = games.flatMap((game_code, gameIndex) =>
      Array.from({ length: 50 }, (_, index) => ({
        id: `gbot-${game_code.toLowerCase()}-${String(index + 1).padStart(2, '0')}`,
        display_name: `Fallback ${gameIndex}-${index}`,
        avatar_url: null,
        persona_seed: gameIndex * 50 + index + 1,
        game_code,
      })),
    );

    mocks.gameBotNameFindMany.mockResolvedValue(pool);
    mocks.gameBotFindMany.mockResolvedValue(bots);
    await warmBotNames();
    await refreshBotIdentityCache();

    const activeNames = new Set<string>();
    const betTime = new Date('2027-01-02T00:00:00Z');
    for (const bot of bots) {
      const identity = resolveGameIdentitySync(bot.id, `live-round-${bot.game_code}`, betTime);
      expect(identity.display_name).toBeTruthy();
      expect(activeNames.has(identity.display_name!)).toBe(false);
      activeNames.add(identity.display_name!);
    }
    expect(activeNames.size).toBe(200);
  });
});
