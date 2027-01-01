import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { historyPrefix, warmHistoryCounts } from '@/modules/round-history/history-prefix';

const mocks = vi.hoisted(() => ({ query: vi.fn(), games: vi.fn() }));
vi.mock('@/lib/prisma', () => ({
  default: { $queryRaw: mocks.query, game: { findMany: mocks.games } },
}));

describe('public history pagination', () => {
  beforeEach(() => { vi.resetAllMocks(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('counts matching results, shares concurrent work and advances from the last terminal round', async () => {
    mocks.query.mockResolvedValueOnce([{ through: 9n, first_mutable: 10n, total: 6n }]);
    const read = () => historyPrefix('TEEN_PATTI', 'a');
    const first = await Promise.all([read(), read()]);
    expect(first[0]).toEqual({ through: 9n, total: 6 });
    expect(first[1]).toEqual(first[0]);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(3600001);
    mocks.query.mockResolvedValueOnce([{ through: 12n, first_mutable: null, total: 2n }]);
    expect(await read()).toEqual({ through: 12n, total: 8 });
    expect(mocks.query.mock.calls[1]![0].values).toEqual(['a', 9n]);
  });

  it('leaves an out-of-order mutable round in the live tail', async () => {
    mocks.query.mockResolvedValueOnce([{ through: 9n, first_mutable: 4n, total: 7n }]);
    expect(await historyPrefix('GREEDY', 'b')).toEqual({ through: 0n, total: 0 });
  });

  it('drops failed warmups and isolates replacement game IDs', async () => {
    mocks.games.mockResolvedValue([{ code: 'LUCKY_77', id: 'c' }]);
    mocks.query.mockRejectedValueOnce(new Error('temporary'));
    await expect(warmHistoryCounts()).rejects.toThrow('temporary');
    mocks.query.mockResolvedValueOnce([{ through: 4n, first_mutable: null, total: 4n }]);
    expect((await historyPrefix('LUCKY_77', 'c')).total).toBe(4);
    mocks.query.mockResolvedValueOnce([{ through: null, first_mutable: 1n, total: 0n }]);
    expect(await historyPrefix('LUCKY_77', 'd')).toEqual({ through: 0n, total: 0 });
  });
});
