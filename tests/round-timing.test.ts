import { expect, it } from 'vitest';
import { DEFAULT_ROUND_TIMING, timingChanged } from '@/modules/game-admin/round-timing';
import { lockElapsed, resultEndsAt } from '@/workers/round-timing';

it('uses the same 30/1/10/5 defaults and detects each timer independently', () => {
  expect(DEFAULT_ROUND_TIMING).toEqual({
    betting_duration_ms: 30000, lock_duration_ms: 1000,
    drawing_duration_ms: 10000, result_duration_ms: 5000,
  });
  expect(timingChanged(DEFAULT_ROUND_TIMING, { ...DEFAULT_ROUND_TIMING })).toBe(false);
  for (const key of Object.keys(DEFAULT_ROUND_TIMING)) {
    expect(timingChanged(DEFAULT_ROUND_TIMING, { ...DEFAULT_ROUND_TIMING, [key]: 6000 })).toBe(true);
  }
});

it('respects the round lock even if the draw is ready early', () => {
  expect(lockElapsed(null, 1000, new Date(5000))).toBe(false);
  expect(lockElapsed(new Date(30000), 1000, new Date(30999))).toBe(false);
  expect(lockElapsed(new Date(30000), 1000, new Date(31000))).toBe(true);
  expect(lockElapsed(new Date(30000), 1250, new Date(31000))).toBe(false);
});

it('keeps a full winning window after a delayed reveal', () => {
  expect(resultEndsAt(new Date(41000), null, 5000)).toEqual(new Date(46000));
  expect(resultEndsAt(new Date(41000), new Date(41325), 5000)).toEqual(new Date(46325));
});
