import { roundNames } from './round-names';
import { GameBotStatus } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { redisClient } from '@/infrastructure/redis/redis.client';

const BOT_CACHE_KEY = 'game-bots:active-ids';
const BOT_PROFILE_CACHE_KEY = 'game-bots:profiles';
const CACHE_TTL_SECONDS = 60;

type BotRecord = {
  id: string;
  display_name: string;
  avatar_url: string | null;
  persona_seed: number;
  game_code: string;
};

let chooseName = roundNames([]);

// Names are immutable after import. Never load them in the bet transaction.
export const warmBotNames = async () => {
  chooseName = roundNames(await prisma.gameBotName.findMany({ orderBy: { slot: 'asc' } }));
};

let memory_loaded_at = 0;
// Build the lookups once per refresh. The public identity functions only
// read them; repeatedly rebuilding two full maps on every tap is unnecessary.
function indexBots(records: BotRecord[]) {
  return {
    ids: new Set(records.map((bot) => bot.id)),
    profiles: new Map(records.map((bot) => [
      bot.id, bot,
    ])),
    records,
  };
}
let memory = indexBots([]);

const loadActiveBots = async () => {
  const now = Date.now();
  if (now - memory_loaded_at < CACHE_TTL_SECONDS * 1000 && memory.records.length > 0) {
    return memory;
  }

  if (redisClient.isReady) {
    const cached_ids = await redisClient.sMembers(BOT_CACHE_KEY);
    if (cached_ids.length > 0) {
      const bots = prisma.gameBot
        ? await prisma.gameBot.findMany({
            where: { id: { in: cached_ids }, status: GameBotStatus.active },
            select: { id: true, display_name: true, avatar_url: true, persona_seed: true, game_code: true },
          })
        : [];
      memory = indexBots(bots);
      memory_loaded_at = now;
      return memory;
    }
  }

  const bots = prisma.gameBot
    ? await prisma.gameBot.findMany({
        where: { status: GameBotStatus.active },
        select: { id: true, display_name: true, avatar_url: true, persona_seed: true, game_code: true },
      })
    : [];
  memory = indexBots(bots);
  memory_loaded_at = now;

  if (redisClient.isReady) {
    await redisClient.del(BOT_CACHE_KEY);
    await redisClient.del(BOT_PROFILE_CACHE_KEY);
    if (bots.length) {
      await redisClient.sAdd(BOT_CACHE_KEY, bots.map((bot) => bot.id));
      await redisClient.expire(BOT_CACHE_KEY, CACHE_TTL_SECONDS);
      const profile_entries = Object.fromEntries(
        bots.map((bot) => [
          bot.id,
          JSON.stringify(publicIdentity(bot.id, bot)),
        ]),
      );
      await redisClient.hSet(BOT_PROFILE_CACHE_KEY, profile_entries);
      await redisClient.expire(BOT_PROFILE_CACHE_KEY, CACHE_TTL_SECONDS);
    }
  }

  return memory;
};

export const botIdentityVersion = (): number => memory_loaded_at;

export const refreshBotIdentityCache = async (): Promise<void> => {
  memory_loaded_at = 0;
  await loadActiveBots();
};

export const isBotUserId = async (user_id: string): Promise<boolean> => {
  const { ids } = await loadActiveBots();
  return ids.has(user_id);
};

export const isBotUserIdSync = (user_id: string): boolean =>
  memory.ids.has(user_id);

export const getActiveBotIds = async (): Promise<string[]> => {
  const { ids } = await loadActiveBots();
  return [...ids];
};

export const getActiveBots = async (game_code?: string) => {
  const { records } = await loadActiveBots();
  if (!game_code) return records;
  return records.filter((bot) => bot.game_code === game_code);
};

export type GamePublicIdentity = {
  display_name: string | null;
  avatar_url: string | null;
};

function publicIdentity(
  userId: string, bot?: BotRecord, roundId?: string, firstBet?: Date,
): GamePublicIdentity {
  if (!bot) return { display_name: `Player ${userId.slice(-6)}`, avatar_url: null };
  const name = roundId && chooseName(roundId, bot.persona_seed, firstBet);
  return { display_name: '[BOT] ' + (name || bot.display_name), avatar_url: bot.avatar_url };
}

export const resolveGameIdentity = async (user_id: string): Promise<GamePublicIdentity> => {
  const { profiles } = await loadActiveBots();
  return publicIdentity(user_id, profiles.get(user_id));
};

export const resolveGameIdentities = async (
  user_ids: string[], roundId?: string,
): Promise<Map<string, GamePublicIdentity>> => {
  const { profiles } = await loadActiveBots();
  return new Map([...new Set(user_ids)].map(user_id =>
    [user_id, publicIdentity(user_id, profiles.get(user_id), roundId)],
  ));
};

export const resolveGameIdentitySync = (
  user_id: string, roundId?: string, firstBet?: Date,
): GamePublicIdentity => publicIdentity(user_id, memory.profiles.get(user_id), roundId, firstBet);

export const attachUserId = (
  user_id: string,
  identity: GamePublicIdentity,
): GreedyPublicIdentityLike => ({
  user_id,
  display_name: identity.display_name,
  avatar_url: identity.avatar_url,
});

export type GreedyPublicIdentityLike = {
  user_id: string;
  display_name: string | null;
  avatar_url: string | null;
};
