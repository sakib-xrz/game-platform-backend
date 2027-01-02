import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ watermark: new Date(0), statements: 0 }));
vi.mock('@/lib/prisma', () => {
  const db = {
    analyticsRollupState: {
      findUnique: async () => ({ watermark: state.watermark }),
      update: async ({ data }: { data: { watermark: Date } }) => {
        state.watermark = data.watermark;
        vi.advanceTimersByTime(5);
      },
    },
    $queryRaw: async () => [{ locked: true }],
    $executeRaw: async () => { state.statements++; return 0; },
    $transaction: (fn: (tx: unknown) => Promise<Date>) => fn(db),
  };
  return { default: db };
});

import { runAnalyticsRollup } from '@/modules/analytics/analytics.rollup';

afterEach(() => vi.useRealTimers());

it('stops at the tick cutoff even if each SQL transaction advances wall time', async () => {
  vi.useFakeTimers();
  const start = Date.UTC(2027, 0, 2);
  vi.setSystemTime(start);
  state.watermark = new Date(start - 75_000);
  state.statements = 0;
  expect(await runAnalyticsRollup(100)).toBe(1);
  expect(state.statements).toBe(15);
  expect(state.watermark.getTime()).toBe(start - 60_000);
  vi.advanceTimersByTime(15_000);
  const next = Date.now();
  expect(await runAnalyticsRollup(100)).toBe(1);
  expect(state.watermark.getTime()).toBe(next - 60_000);
});

it('still fills whole days and the partial final window without gaps', async () => {
  vi.useFakeTimers();
  const start = Date.UTC(2027, 0, 2);
  vi.setSystemTime(start);
  state.watermark = new Date(start - 2 * 86_400_000 - 61_000);
  expect(await runAnalyticsRollup(100)).toBe(3);
  expect(state.watermark.getTime()).toBe(start - 60_000);
});
