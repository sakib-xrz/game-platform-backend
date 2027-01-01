import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { expect, it, vi } from 'vitest';
import { shareRead } from '@/utils/share-read';
import { snapshotWinners } from '@/modules/round-history/snapshot-winners';
import { collectTimings, recordHostDebit } from '@/utils/player-latency';
import { playerTiming } from '@/middlewares/player-timing';

vi.mock('@/infrastructure/redis/redis.client', () => ({ redisClient: {} }));
vi.mock('@/modules/game-bot/bot-identity', () => ({ botIdentityVersion: () => 1 }));

it('shares only simultaneous reads, and retries after a failure', async () => {
  const load = vi.fn().mockResolvedValueOnce('first').mockRejectedValueOnce(Error('down')).mockResolvedValue('new');
  const read = shareRead(load);
  expect(await Promise.all([read(), read()])).toEqual(['first', 'first']);
  await expect(read()).rejects.toThrow('down');
  expect(await read()).toBe('new');
  expect(load).toHaveBeenCalledTimes(3);
});

it('invalidates public winners on changed result, error and expiry', async () => {
  vi.useFakeTimers();
  try {
    const load = vi.fn().mockRejectedValueOnce(Error('down')).mockResolvedValue([]);
    const read = snapshotWinners<{ round_id: string; payout: bigint }, unknown[]>(load);
    const target = { round_id: 'one', payout: 2n };
    await expect(read([target])).rejects.toThrow('down');
    await read([target]);
    await read([{ ...target }]);
    expect(load).toHaveBeenCalledTimes(2);
    await read([{ ...target, payout: 3n }]);
    await read([{ ...target, round_id: 'two' }]);
    expect(load).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(5001);
    await read([{ ...target, round_id: 'two' }]);
    expect(load).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps only bounded route labels and status classes in a timing window', () => {
  for (const path of ['/api/v1/games/greedy/rounds/private-id', '/api/v1/admin/wallets']) {
    const res = Object.assign(new EventEmitter(), { locals: {}, statusCode: 409 });
    playerTiming({ method: 'GET', path } as Request, res as unknown as Response, vi.fn());
    res.emit('finish');
  }
  expect(collectTimings()).toEqual({
    'greedy/round:4xx': { count: 1, p50: expect.any(Number), p95: expect.any(Number) },
  });
  expect(collectTimings()).toEqual({});
});

it('partitions rejected bets by declared error codes only', () => {
  for (const code of ['BET_CLOSED', 'BET_ROUND_LIMIT', 'private-detail']) {
    const res = Object.assign(new EventEmitter(), {
      locals: { playerErrorCode: code }, statusCode: 409,
    });
    playerTiming({ method: 'POST', path: '/api/v1/games/teen-patti/bets' } as Request,
      res as unknown as Response, vi.fn());
    res.emit('finish');
  }
  expect(Object.keys(collectTimings())).toEqual([
    'teen-patti/bets:4xx:BET_CLOSED',
    'teen-patti/bets:4xx:BET_ROUND_LIMIT',
    'teen-patti/bets:4xx',
  ]);
});

it('separates external debit latency from player request times and drops old samples', () => {
  recordHostDebit('success', 8000);
  for (let i = 0; i < 1024; i++) recordHostDebit('success', 114);
  recordHostDebit('failure', 750);
  expect(collectTimings()).toEqual({
    'host/debit:success': { count: 1025, p50: 114, p95: 114 },
    'host/debit:failure': { count: 1, p50: 750, p95: 750 },
  });
  expect(collectTimings()).toEqual({});
});
