import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { playerTiming, startPlayerTimings } from '@/middlewares/player-timing';
import { collectTimings } from '@/utils/player-latency';
import {
  betPhase, betReplay, betTimingKey, collectBetTimings, preflightClosed,
  transactionClosed, waitForBetWallet,
} from '@/utils/bet-timing';

const redis = vi.hoisted(() => ({
  isReady: true, set: vi.fn().mockResolvedValue('OK'), multi: vi.fn().mockReturnThis(),
  lPush: vi.fn().mockReturnThis(), lTrim: vi.fn().mockReturnThis(),
  expire: vi.fn().mockReturnThis(), exec: vi.fn().mockRejectedValue(new Error('offline')),
}));
vi.mock('@/infrastructure/redis/redis.client', () => ({ redisClient: redis }));

afterEach(() => {
  collectBetTimings();
  collectTimings();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

function request(game: string, next: () => void, statusCode = 201, playerErrorCode = '') {
  const res = Object.assign(new EventEmitter(), { statusCode, locals: { playerErrorCode } });
  playerTiming({ method: 'POST', path: '/api/v1/games/' + game + '/bets' } as Request,
    res as unknown as Response, next);
  return res;
}

it('isolates overlapping requests and subtracts only the union of awaited wallet intervals', async () => {
  vi.useFakeTimers();
  const first = deferred<number>();
  const second = deferred<number>();
  const done = deferred<void>();
  const a = request('greedy', async () => {
    vi.advanceTimersByTime(4);
    betPhase('journal');
    vi.advanceTimersByTime(3);
    const result = await Promise.all([waitForBetWallet(first.promise), waitForBetWallet(second.promise)]);
    expect(result).toEqual([1, 2]);
    betPhase('write');
    done.resolve();
  });
  const b = request('teen-patti', () => betPhase('roundCheck'));
  vi.advanceTimersByTime(5);
  first.resolve(1);
  await Promise.resolve();
  b.emit('finish');
  vi.advanceTimersByTime(10);
  second.resolve(2);
  await done.promise;
  vi.advanceTimersByTime(2);
  a.emit('finish');
  a.emit('close');

  const results = collectBetTimings();
  expect(results['greedy/accepted']).toMatchObject({ count: 1, ms: {
    service: { p95: 9 }, wallet: { p95: 15 }, total: { p95: 24 },
    entry: { p95: 4 }, journal: { p95: 3 }, write: { p95: 2 },
  } });
  expect(results['teen-patti/accepted']?.ms).toMatchObject({
    service: { p95: 5 }, wallet: { p95: 0 }, roundCheck: { p95: 5 },
  });
  expect(Object.keys(results)).toHaveLength(2);
});

it('keeps failed wallet waits separate and computes service times before percentiles', async () => {
  vi.useFakeTimers();
  for (const [local, remote] of [[1, 100], [50, 1]] as const) {
    const done = deferred<void>();
    const res = request('greedy', async () => {
      vi.advanceTimersByTime(local);
      const failed = waitForBetWallet(Promise.reject(new Error('sensitive value')));
      vi.advanceTimersByTime(remote);
      await expect(failed).rejects.toThrow('sensitive value');
      done.resolve();
    }, 504, 'secret');
    await done.promise;
    res.emit('finish');
  }
  const results = collectBetTimings();
  expect(results['greedy/error']?.ms).toMatchObject({
    service: { p95: 50 }, wallet: { p95: 100 }, total: { p95: 101 },
  });
  expect(JSON.stringify(results)).not.toMatch(/secret|sensitive/);
});

it('identifies gates without persisting identifiers or mixing replays into successful bets', () => {
  const row = { game_code: 'CODE', status: 'betting_open', id: 'private', runtime_round_id: 'private',
    betting_ends_at: new Date(100), server_now: new Date(170) };
  for (const mark of [
    () => preflightClosed(false, true, 257.1),
    () => preflightClosed(false, null, null),
    () => preflightClosed(true, true, -2),
    () => preflightClosed(false, false, -100),
    () => transactionClosed(true, 'CODE', row),
    () => transactionClosed(false, 'CODE', { ...row, runtime_round_id: null }),
  ]) request('greedy-classic', mark, 409, 'BET_CLOSED').emit('finish');
  request('greedy-classic', betReplay).emit('finish');
  const result = collectBetTimings();
  expect(Object.keys(result)).toEqual([
    'greedy-classic/closed/preflight/margin', 'greedy-classic/closed/preflight/missing',
    'greedy-classic/closed/recheck/expired', 'greedy-classic/closed/preflight/inactive',
    'greedy-classic/closed/afterDebit/expired', 'greedy-classic/closed/transaction/differentRound',
    'greedy-classic/replayed',
  ]);
  expect(result['greedy-classic/closed/afterDebit/expired']?.ms.remaining?.p50).toBe(-70);
  expect(JSON.stringify(result)).not.toContain('private');
});

it('separates aborts, ignores unknown games, caps samples and resets windows', () => {
  vi.useFakeTimers();
  const res = request('lucky-77', () => {});
  res.emit('close');
  res.emit('finish');
  request('private', () => {}).emit('finish');
  for (let i = 0; i < 1025; i++) {
    request('lucky-77', () => vi.advanceTimersByTime(i ? 1 : 999)).emit('finish');
  }
  const results = collectBetTimings();
  expect(Object.keys(results)).toEqual(['lucky-77/aborted', 'lucky-77/accepted']);
  expect(results['lucky-77/accepted']).toMatchObject({
    count: 1025, ms: { service: { n: 1024, max: 1 } },
  });
  expect(collectBetTimings()).toEqual({});
});

it('publishes capped, expiring history only after completion, tolerating a failed flush', async () => {
  vi.useFakeTimers();
  const timer = startPlayerTimings();
  const res = request('greedy', () => {});
  vi.advanceTimersByTime(30_000);
  expect(redis.multi).not.toHaveBeenCalled();
  res.emit('finish');
  expect(redis.multi).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  clearInterval(timer);
  expect(redis.lPush).toHaveBeenCalledWith(betTimingKey, expect.stringContaining('greedy/accepted'));
  expect(redis.lTrim).toHaveBeenCalledWith(betTimingKey, 0, 119);
  expect(redis.expire).toHaveBeenCalledWith(betTimingKey, 3600);
  expect(redis.exec).toHaveBeenCalledTimes(1);
});
