import { GAME_SLICE_SIZE, roundNames } from './round-names';
import { GameBotStatus } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { redisClient } from '@/infrastructure/redis/redis.client';

const BOT_CACHE_KEY = 'game-bots:active-ids';
const BOT_PROFILE_CACHE_KEY = 'game-bots:profiles';
const CACHE_TTL_SECONDS = 60;
const HUMAN_CACHE_TTL_MS = 5 * 60 * 1000;
const HUMAN_CACHE_MAX = 10_000;

type HumanProfileEntry = {
  display_name: string;
  avatar_url: string | null;
  expires_at: number;
};

const human_profiles = new Map<string, HumanProfileEntry>();

export const rememberHumanIdentity = (
  user_id: string,
  display_name?: string | null,
  avatar_url?: string | null,
): void => {
  const id = user_id?.trim();
  const name = display_name?.trim();
  if (!id || !name) return;
  const now = Date.now();
  if (human_profiles.size >= HUMAN_CACHE_MAX) {
    for (const [key, entry] of human_profiles) {
      if (entry.expires_at <= now) human_profiles.delete(key);
    }
    if (human_profiles.size >= HUMAN_CACHE_MAX) {
      const oldest = human_profiles.keys().next().value;
      if (oldest) human_profiles.delete(oldest);
    }
  }
  human_profiles.set(id, {
    display_name: name,
    avatar_url: avatar_url?.trim() || null,
    expires_at: now + HUMAN_CACHE_TTL_MS,
  });
};

const readCachedHumanIdentity = (user_id: string): GamePublicIdentity | undefined => {
  const cached = human_profiles.get(user_id);
  if (!cached) return undefined;
  if (cached.expires_at <= Date.now()) {
    human_profiles.delete(user_id);
    return undefined;
  }
  return { display_name: cached.display_name, avatar_url: cached.avatar_url };
};

export const warmHumanIdentities = async (user_ids: readonly string[]): Promise<void> => {
  if (!prisma.platformUser?.findMany || !user_ids.length) return;
  const { ids: bot_ids } = await loadActiveBots();
  const now = Date.now();
  const missing = [...new Set(user_ids)].filter((id) => {
    if (!id || bot_ids.has(id)) return false;
    const cached = human_profiles.get(id);
    return !cached || cached.expires_at <= now;
  });
  if (!missing.length) return;

  const users = await prisma.platformUser.findMany({
    where: { id: { in: missing } },
    select: { id: true, display_name: true, photo_url: true },
  });
  for (const user of users) {
    rememberHumanIdentity(user.id, user.display_name, user.photo_url);
  }
};

type BotRecord = {
  id: string;
  display_name: string;
  avatar_url: string | null;
  persona_seed: number;
  game_code: string;
};

type IndexedBotRecord = BotRecord & {
  game_slot: number;
};

let chooseName = roundNames([]);
let names_loaded = false;

// Names are immutable after import. Never load them in the bet transaction.
export const warmBotNames = async () => {
  const rows = prisma.gameBotName
    ? await prisma.gameBotName.findMany({ orderBy: { slot: 'asc' } })
    : [];
  chooseName = roundNames(rows);
  names_loaded = rows.length > 0;
};

let memory_loaded_at = 0;
// Build the lookups once per refresh. The public identity functions only
// read them; repeatedly rebuilding two full maps on every tap is unnecessary.
function indexBots(records: BotRecord[]) {
  const sorted = [...records].sort(
    (left, right) =>
      (left.persona_seed - right.persona_seed) || left.id.localeCompare(right.id),
  );
  const usedByGame = new Map<string, Set<number>>();
  const profiles = new Map<string, IndexedBotRecord>();

  for (const bot of sorted) {
    let used = usedByGame.get(bot.game_code);
    if (!used) {
      used = new Set<number>();
      usedByGame.set(bot.game_code, used);
    }
    const preferred = ((Math.max(1, bot.persona_seed) - 1) % GAME_SLICE_SIZE) + 1;
    let game_slot = preferred;
    if (used.has(game_slot)) {
      for (let step = 1; step <= GAME_SLICE_SIZE; step += 1) {
        const candidate = ((preferred + step - 1) % GAME_SLICE_SIZE) + 1;
        if (!used.has(candidate)) {
          game_slot = candidate;
          break;
        }
      }
    }
    used.add(game_slot);
    profiles.set(bot.id, { ...bot, game_slot });
  }

  return {
    ids: new Set(records.map((bot) => bot.id)),
    profiles,
    records,
  };
}
let memory = indexBots([]);

const loadActiveBots = async () => {
  if (!names_loaded && prisma.gameBotName) {
    await warmBotNames();
  }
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
          JSON.stringify(publicIdentity(bot.id, memory.profiles.get(bot.id))),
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
  userId: string, bot?: IndexedBotRecord, roundId?: string, firstBet?: Date,
): GamePublicIdentity {
  if (!bot) {
    return readCachedHumanIdentity(userId) ?? {
      display_name: `Player ${userId.slice(-6)}`,
      avatar_url: null,
    };
  }
  const name = chooseName(roundId || bot.id, bot.game_slot, firstBet, bot.game_code);
  return { display_name: name || bot.display_name, avatar_url: bot.avatar_url };
}

export const resolveGameIdentity = async (user_id: string): Promise<GamePublicIdentity> => {
  const { profiles } = await loadActiveBots();
  if (!profiles.has(user_id)) {
    await warmHumanIdentities([user_id]);
  }
  return publicIdentity(user_id, profiles.get(user_id));
};

export const resolveGameIdentities = async (
  user_ids: string[], roundId?: string,
): Promise<Map<string, GamePublicIdentity>> => {
  const unique_ids = [...new Set(user_ids)];
  const { profiles } = await loadActiveBots();
  await warmHumanIdentities(unique_ids.filter((id) => !profiles.has(id)));
  return new Map(unique_ids.map(user_id =>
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
