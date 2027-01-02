import { AsyncLocalStorage } from 'node:async_hooks';

type Phase = 'entry' | 'requestLock' | 'replayCheck' | 'preflight' | 'journal'
  | 'confirmation' | 'playerLock' | 'beginTx' | 'dbPlayerLock' | 'idempotency'
  | 'roundCheck' | 'write' | 'endTx' | 'retry' | 'compensation' | 'response';
type Gate = 'preflight' | 'recheck' | 'transaction' | 'afterDebit';
type Cause = 'missing' | 'differentRound' | 'inactive' | 'expired' | 'margin' | 'noDeadline';
type Sample = Partial<Record<Phase | 'total' | 'service' | 'wallet' | 'remaining', number>>;

const active = new AsyncLocalStorage<BetTiming>();
const limit = 1024;
const groups = new Map<string, { count: number; samples: Sample[] }>();

// One monotonic clock per HTTP bet. Only time explicitly awaited wallet calls,
// never background mirror checks. Overlapping waits consume wall time once.
export class BetTiming {
  private phase: Phase = 'entry';
  private last: number;
  private waiting = 0;
  private done = false;
  private replay = false;
  private closed = 'unknown';
  private sample: Sample = { wallet: 0 };

  constructor(private game: string, private start: number) {
    this.last = start;
  }

  run(next: () => void) {
    active.run(this, next);
  }

  private tick() {
    const now = performance.now();
    const key = this.waiting ? 'wallet' : this.phase;
    this.sample[key] = (this.sample[key] ?? 0) + now - this.last;
    this.last = now;
  }

  mark(phase: Phase) {
    if (this.done) return;
    this.tick();
    this.phase = phase;
  }

  markReplay() {
    this.replay = true;
  }

  closeGate(gate: Gate, cause: Cause, remaining?: number | null) {
    if (this.done) return;
    this.closed = gate + '/' + cause;
    if (remaining != null && Number.isFinite(remaining)) this.sample.remaining = remaining;
  }

  async wait<T>(pending: Promise<T>): Promise<T> {
    if (this.done) return pending;
    this.tick();
    this.waiting++;
    try {
      return await pending;
    } finally {
      if (!this.done) this.tick();
      this.waiting--;
    }
  }

  finish(status: number, code?: string) {
    if (this.done) return;
    this.tick();
    this.done = true;
    const outcome = status === 0 ? 'aborted'
      : status >= 500 ? 'error'
      : status >= 400 ? (code === 'BET_CLOSED' ? 'closed/' + this.closed : 'rejected')
      : this.replay ? 'replayed' : 'accepted';
    const key = this.game + '/' + outcome;
    const total = this.last - this.start;
    this.sample.total = total;
    this.sample.service = Math.max(0, total - this.sample.wallet!);
    let bucket = groups.get(key);
    if (!bucket) groups.set(key, bucket = { count: 0, samples: [] });
    bucket.samples[bucket.count++ % limit] = this.sample;
  }
}

export const betPhase = (phase: Phase) => active.getStore()?.mark(phase);
export const betReplay = () => active.getStore()?.markReplay();
export const waitForBetWallet = <T>(pending: Promise<T>) => active.getStore()?.wait(pending) ?? pending;

export function preflightClosed(recheck: boolean, openStatus?: boolean | null, remaining?: number | null) {
  active.getStore()?.closeGate(recheck ? 'recheck' : 'preflight',
    openStatus == null ? 'missing' : !openStatus ? 'inactive'
      : remaining == null ? 'noDeadline' : remaining <= 0 ? 'expired' : 'margin', remaining);
}

export function transactionClosed(prepaid: boolean, game: string, row?: {
  game_code: string; id: string; runtime_round_id: string | null; status: string;
  betting_ends_at: Date | null; server_now: Date;
}) {
  const trace = active.getStore();
  if (!trace) return;
  const remaining = row?.betting_ends_at ? Number(row.betting_ends_at) - Number(row.server_now) : null;
  trace.closeGate(prepaid ? 'afterDebit' : 'transaction',
    !row ? 'missing' : row.game_code !== game || row.runtime_round_id !== row.id ? 'differentRound'
      : row.status !== 'betting_open' ? 'inactive' : remaining == null ? 'noDeadline' : 'expired', remaining);
}

function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  const p = (q: number) => Number(values[Math.ceil(q * values.length) - 1]!.toFixed(1));
  return { n: values.length, p50: p(.5), p95: p(.95), p99: p(.99), max: p(1) };
}

// Compute percentiles only on flush. Count includes every completion, n is the
// number of retained samples that visited a given phase (including retries once).
export function collectBetTimings() {
  const result: Record<string, { count: number; ms: Record<string, ReturnType<typeof distribution>> }> = {};
  for (const [label, { count, samples }] of groups) {
    const columns = new Map<string, number[]>();
    for (const sample of samples) {
      for (const [phase, ms] of Object.entries(sample)) {
        let values = columns.get(phase);
        if (!values) columns.set(phase, values = []);
        values.push(ms);
      }
    }
    const ms = Object.fromEntries([...columns].map(([k, values]) => [k, distribution(values)]));
    result[label] = { count, ms };
  }
  groups.clear();
  return result;
}

export const betTimingKey = 'game-api:bet-timing:v1';
