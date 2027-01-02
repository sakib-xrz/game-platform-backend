/** New games only. Each round uses the values from its own config version. */
export const DEFAULT_ROUND_TIMING = {
  betting_duration_ms: 30_000,
  lock_duration_ms: 1_000,
  drawing_duration_ms: 10_000,
  result_duration_ms: 5_000,
};

type Timing = typeof DEFAULT_ROUND_TIMING;
export const timingChanged = (before: Timing, after: Timing) =>
  (Object.keys(DEFAULT_ROUND_TIMING) as (keyof Timing)[]).some(
    (key) => before[key] !== after[key],
  );
