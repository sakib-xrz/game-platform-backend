// In-memory bounded windows only. Never use identifiers, URLs or error messages as labels.
const samples = new Map<string, { count: number; recent: number[] }>();
const LIMIT = 1024;

export function recordRouteTiming(key: string, ms: number) {
  let bucket = samples.get(key);
  if (!bucket) samples.set(key, bucket = { count: 0, recent: [] });
  bucket.recent[bucket.count++ % LIMIT] = ms;
}

export function recordHostDebit(result: 'success' | 'failure', ms: number) {
  recordRouteTiming('host/debit:' + result, ms);
}

export function collectTimings() {
  const result: Record<string, { count: number; p50: number; p95: number }> = {};
  for (const [label, { count, recent }] of samples) {
    recent.sort((a, b) => a - b);
    const percentile = (p: number) => Number(recent[Math.ceil(recent.length * p) - 1]!.toFixed(1));
    result[label] = { count, p50: percentile(0.5), p95: percentile(0.95) };
  }
  samples.clear();
  return result;
}
