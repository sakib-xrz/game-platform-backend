import { beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    client: {
      isReady: true,
      set: vi.fn(async (key: string, value: string, opts: { condition?: string }) => {
        if (opts?.condition === 'NX' && store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }),
      eval: vi.fn(async (_script: string, opts: { keys: string[]; arguments: string[] }) => {
        const key = opts.keys[0]!;
        if (store.get(key) === opts.arguments[0]!) {
          store.delete(key);
          return 1;
        }
        return 0;
      }),
    },
  };
});

vi.mock('@/infrastructure/redis/redis.client', () => ({ redisClient: redis.client }));
vi.mock('@/lib/prisma', () => ({ default: {} }));

import { withPlayerBetLock, withSeamlessBetLock } from '@/modules/platform-integration/seamless-wallet.services';

const prepaid = { idempotencyKey: 'game-bet:x' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('withSeamlessBetLock', () => {
  beforeEach(() => {
    redis.store.clear();
    redis.client.isReady = true;
    redis.client.set.mockClear();
    redis.client.eval.mockClear();
  });

  it('runs the same player\'s bets one at a time', async () => {
    let running = 0;
    let maxRunning = 0;
    const job = async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(30);
      running -= 1;
      return 'done';
    };
    const results = await Promise.all([1, 2, 3, 4].map(() => withSeamlessBetLock('u1', prepaid, job)));
    expect(results).toEqual(['done', 'done', 'done', 'done']);
    expect(maxRunning).toBe(1);
    expect(redis.store.size).toBe(0);
  });

  it('propagates a refused bet once and releases the player queue', async () => {
    await expect(withPlayerBetLock('u5', async () => {
      throw new Error('closed');
    })).rejects.toThrow('closed');
    await expect(withPlayerBetLock('u5', async () => 'ok')).resolves.toBe('ok');
    expect(redis.store.size).toBe(0);
  });

  it('does not block different players', async () => {
    let running = 0;
    let maxRunning = 0;
    const job = async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(30);
      running -= 1;
    };
    await Promise.all(['a', 'b', 'c'].map((u) => withSeamlessBetLock(u, prepaid, job)));
    expect(maxRunning).toBe(3);
  });

  it('releases the lock when the transaction throws', async () => {
    await expect(
      withSeamlessBetLock('u2', prepaid, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(redis.store.size).toBe(0);
  });

  it('skips the lock when nothing was pre-debited or Redis is down', async () => {
    await withSeamlessBetLock('u3', null, async () => undefined);
    redis.client.isReady = false;
    await withSeamlessBetLock('u3', prepaid, async () => undefined);
    expect(redis.client.set).not.toHaveBeenCalled();
  });

  it('still runs the bet if Redis errors (never refuses an already-debited bet)', async () => {
    redis.client.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(withSeamlessBetLock('u4', prepaid, async () => 'ok')).resolves.toBe('ok');
  });
});
