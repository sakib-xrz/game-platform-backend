import { beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({ isReady: true, set: vi.fn(), exists: vi.fn() }));
vi.mock('@/infrastructure/redis/redis.client', () => ({ redisClient: redis }));

import prisma from '@/lib/prisma';
import { announcePlanWorker, loadPlanReadyGames } from '@/modules/game-bot/outcome-plan-worker';

describe('workers that support plans', () => {
  beforeEach(() => {
    redis.isReady = true;
    redis.set.mockReset().mockResolvedValue('OK');
    redis.exists.mockReset().mockImplementation(async (key: string) => (key.endsWith(':new-worker') ? 1 : 0));
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([
      { lease_key: 'game-worker:greedy', owner_id: 'new-worker' },
      { lease_key: 'game-worker:lucky-77', owner_id: 'old-worker' },
    ] as any);
  });
  const ready = async () => [...(await loadPlanReadyGames(['greedy', 'lucky-77', 'teen-patti']))];

  it('counts only games run by a worker that announced itself', async () => {
    // lucky-77 runs on old code and teen-patti has no live worker.
    expect(await ready()).toEqual(['greedy']);
  });

  it('treats every game as not ready when Redis cannot answer', async () => {
    redis.exists.mockRejectedValue(new Error('down'));
    expect(await ready()).toEqual([]);
    redis.isReady = false;
    expect(await ready()).toEqual([]);
  });

  it('announces with an expiry and never disturbs the worker', async () => {
    await announcePlanWorker('new-worker');
    expect(redis.set).toHaveBeenCalledWith('house:outcome-plans:worker:new-worker', '1', { EX: 20 });
    redis.set.mockRejectedValue(new Error('down'));
    await expect(announcePlanWorker('new-worker')).resolves.toBeUndefined();
  });
});
