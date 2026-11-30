import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { redisClient } from '@/infrastructure/redis/redis.client';
import { logger } from '@/utils/logger';

/**
 * Plans only work when the worker that runs a game has this code. Each such
 * worker keeps saying so; a worker with older code never does, so a plan it
 * would silently ignore cannot be started.
 */

const ANNOUNCE_SECONDS = 20;
const announceKey = (instance_id: string) => `house:outcome-plans:worker:${instance_id}`;
const leaseKey = (game_code: string) => `game-worker:${game_code}`;

/** Called on every lease refresh. Never throws: it must not disturb the games. */
export const announcePlanWorker = async (instance_id: string): Promise<void> => {
  try {
    if (redisClient.isReady) await redisClient.set(announceKey(instance_id), '1', { EX: ANNOUNCE_SECONDS });
  } catch (error) {
    logger.warn('outcome_plan_worker_announce_failed', { error });
  }
};

/** Games whose current worker is known to support plans (unknown = not ready). */
export const loadPlanReadyGames = async (game_codes: readonly string[]): Promise<Set<string>> => {
  const leases = await prisma.$queryRaw<Array<{ lease_key: string; owner_id: string }>>(Prisma.sql`
    SELECT lease_key, owner_id FROM worker_leases
    WHERE lease_key IN (${Prisma.join(game_codes.map(leaseKey))})
      AND heartbeat_at > CURRENT_TIMESTAMP - INTERVAL '30 seconds'`);
  if (!redisClient.isReady) return new Set();
  const owners = [...new Set(leases.map((lease) => lease.owner_id))];
  const ready_owners = new Set<string>();
  try {
    for (const owner of owners) if (await redisClient.exists(announceKey(owner))) ready_owners.add(owner);
  } catch (error) {
    logger.warn('outcome_plan_worker_check_failed', { error });
    return new Set();
  }
  const ready_keys = new Set(leases.filter((lease) => ready_owners.has(lease.owner_id)).map((lease) => lease.lease_key));
  return new Set(game_codes.filter((game_code) => ready_keys.has(leaseKey(game_code))));
};
