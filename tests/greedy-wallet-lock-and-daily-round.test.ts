import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression tests for the Greedy bug report of 2026-12-15:
 *  - BUG 1: host wallet "Player diamonds are locked" debit refusal, debit
 *    idempotency/recovery and journal-vs-host reconciliation.
 *  - BUG 4: today's round number (Asia/Dhaka day, same rule as Today's
 *    Leaderboard).
 * The host wallet is always mocked; nothing here talks to a real host or DB.
 */

type Transfer = {
  idempotency_key: string;
  status: 'pending' | 'completed' | 'voided' | 'reversed';
  amount: bigint;
  host_confirmed_at: Date | null;
  host_balance_after: bigint | null;
  host_tx_id: string | null;
  last_error?: string | null;
};

const db = vi.hoisted(() => ({
  transfers: new Map<string, any>(),
  idempotency: new Map<string, unknown>(),
}));

const mocks = vi.hoisted(() => ({
  platformUserFindUnique: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock('@/infrastructure/redis/redis.client', () => ({
  redisClient: { isReady: false },
}));

vi.mock('@/lib/prisma', () => ({
  default: {
    platformUser: { findUnique: mocks.platformUserFindUnique },
    idempotencyRecord: {
      findUnique: vi.fn(async (args: any) => {
        const k = args.where.user_id_scope_idempotency_key;
        return db.idempotency.get(`${k.user_id}|${k.scope}|${k.idempotency_key}`) ?? null;
      }),
    },
    seamlessWalletTransfer: {
      findUnique: vi.fn(async (args: any) => db.transfers.get(args.where.idempotency_key) ?? null),
      updateMany: vi.fn(async (args: any) => {
        const row = db.transfers.get(args.where.idempotency_key);
        if (!row) return { count: 0 };
        if (args.where.status && row.status !== args.where.status) return { count: 0 };
        if (args.where.host_confirmed_at === null && row.host_confirmed_at) return { count: 0 };
        Object.assign(row, args.data);
        return { count: 1 };
      }),
    },
    $executeRaw: vi.fn(async ({ text, values }) => {
      if (text.includes('INSERT INTO seamless_wallet_transfers')) {
        const [, key, , , , , amount] = values;
        if (db.transfers.has(key)) return 0;
        db.transfers.set(key, {
          idempotency_key: key, status: 'pending', amount,
          host_confirmed_at: null, host_balance_after: null, host_tx_id: null,
        } satisfies Transfer);
        return 1;
      }
      if (text.includes('SET host_confirmed_at')) {
        const [host_confirmed_at, host_tx_id, host_balance_after, , key] = values;
        const row = db.transfers.get(key);
        if (!row) return 0;
        Object.assign(row, { host_confirmed_at, host_tx_id, host_balance_after });
        return 1;
      }
      throw Error('Unexpected transfer write');
    }),
    $queryRaw: mocks.queryRaw,
  },
}));

import AppError from '@/errors/app-error';
import {
  isHostInsufficientBalanceFailure,
  isHostWalletLockedFailure,
  SeamlessWalletClient,
} from '@/modules/platform-integration/seamless-wallet.client';
import {
  getPlayerBettingBlockStatus,
  invalidateAllUserWalletCache,
  preDebitSeamlessBet,
  recordHostBalanceLockState,
  withPlayerBetLock,
} from '@/modules/platform-integration/seamless-wallet.services';
import {
  computeGreedyDailyRoundNumber,
  deterministicGreedyBetId,
  greedyPhaseSequence,
} from '@/modules/greedy/greedy.utils';

const app = {
  id: 'app-1',
  app_name: 'Host',
  app_key: 'host-live',
  package_name: 'com.host',
  wallet_mode: 'seamless',
  wallet_base_url: 'https://host.invalid/api/v1',
  signing_secret: 'test-secret',
  signing_secret_previous: null,
};

const seamlessUser = (id: string) => ({
  id,
  external_user_id: `ext-${id}`,
  status: 'active',
  platform_app: { ...app, status: 'active' },
});

const openRound = [{
  open: true,
  min_bet: 100n,
  max_single_bet: 100_000n,
  max_round_bet: 1_000_000n,
  committed: 0n,
  in_flight: 0n,
}];

const betInput = (userId: string, clientRequestId = 'req-1') => ({
  userId,
  amount: 1_000n,
  betId: deterministicGreedyBetId(userId, 'greedy.bet', clientRequestId),
  gameCode: 'GREEDY',
  roundId: 'round-1',
  roundTable: 'greedy_rounds',
  idempotencyScope: 'greedy.bet',
  clientRequestId,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** Host wallet fake: applies each idempotency key at most once. */
const makeHost = (startBalance: bigint) => {
  const applied = new Map<string, bigint>();
  let balance = startBalance;
  return {
    applied,
    get balance() {
      return balance;
    },
    debit(key: string, amount: bigint) {
      if (!applied.has(key)) {
        applied.set(key, amount);
        balance -= amount;
      }
      return { balanceAfter: balance, txId: `tx-${applied.size}` };
    },
  };
};

const debitParams = {
  externalUserId: 'ext-1',
  amount: 1_000n,
  idempotencyKey: 'game-bet:abc',
  gameCode: 'GREEDY',
  roundId: 'round-1',
};

beforeEach(() => {
  vi.restoreAllMocks();
  db.transfers.clear();
  db.idempotency.clear();
  mocks.platformUserFindUnique.mockReset();
  mocks.queryRaw.mockReset();
  mocks.queryRaw.mockResolvedValue(openRound);
  invalidateAllUserWalletCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('BUG 1: host wallet debit responses are mapped to player-facing errors', () => {
  it('maps the Kotha live "Player diamonds are locked" refusal to HOST_WALLET_LOCKED in plain language', async () => {
    for (const status of [400, 403, 422, 423]) {
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(status, { success: false, message: 'Player diamonds are locked' })));
      const error = await SeamlessWalletClient.debitRemoteBet(app, debitParams).catch((e) => e);
      expect(error).toBeInstanceOf(AppError);
      expect(error).toMatchObject({ statusCode: 403, code: 'HOST_WALLET_LOCKED' });
      expect(error.message).not.toMatch(/Host wallet rejected/i);
      expect(error.message).toMatch(/wallet is locked/i);
    }
  });

  it('maps insufficient balance and never treats auth/5xx/409 failures as a wallet lock', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(400, { code: 'INSUFFICIENT_BALANCE', message: 'Not enough diamonds' })));
    await expect(SeamlessWalletClient.debitRemoteBet(app, debitParams)).rejects.toMatchObject({
      statusCode: 400,
      code: 'INSUFFICIENT_BALANCE',
    });

    expect(isHostWalletLockedFailure(401, { message: 'Token locked' })).toBe(false);
    expect(isHostWalletLockedFailure(403, { code: 'SIGNATURE_INVALID', message: 'locked' })).toBe(false);
    expect(isHostWalletLockedFailure(500, { message: 'Player diamonds are locked' })).toBe(false);
    expect(isHostWalletLockedFailure(409, { message: 'locked' })).toBe(false);
    expect(isHostWalletLockedFailure(403, { code: 'WALLET_FROZEN' })).toBe(true);
    expect(isHostWalletLockedFailure(400, { code: 'DIAMONDS_LOCKED' })).toBe(true);
    expect(isHostInsufficientBalanceFailure(422, { message: 'insufficient balance' })).toBe(true);
  });

  it('returns the host balance on a successful debit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { success: true, balance: 367_176, transactionId: 'h-1' })));
    await expect(SeamlessWalletClient.debitRemoteBet(app, debitParams)).resolves.toMatchObject({
      balanceAfter: 367_176n,
    });
  });

  it('reports a timeout (not a refusal) when the debit times out and the host has no record', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/transactions/')) return jsonResponse(404, { message: 'not found' });
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }));
    await expect(SeamlessWalletClient.debitRemoteBet(app, debitParams)).rejects.toMatchObject({
      statusCode: 504,
    });
  });
});

describe('BUG 1: pre-debit with a locked host wallet', () => {
  it('voids the journal row, takes no coins, and blocks betting in the snapshot until a debit succeeds', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('locked-1'));
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockRejectedValueOnce(
      new AppError(403, 'Your wallet is locked in the host app, so bets cannot be placed right now. Please unlock your wallet in the app or contact support.', undefined, 'HOST_WALLET_LOCKED'),
    );

    const input = betInput('locked-1');
    await expect(preDebitSeamlessBet(input)).rejects.toMatchObject({ code: 'HOST_WALLET_LOCKED' });

    const row = db.transfers.get(`game-bet:${input.betId}`);
    expect(row.status).toBe('voided');
    expect(row.host_confirmed_at).toBeNull();
    expect(await getPlayerBettingBlockStatus('locked-1')).toMatchObject({ code: 'HOST_WALLET_LOCKED' });

    // A balance read without lock fields must not clear a debit-time lock.
    recordHostBalanceLockState('locked-1', false);
    expect(await getPlayerBettingBlockStatus('locked-1')).toMatchObject({ code: 'HOST_WALLET_LOCKED' });

    // Once the host accepts a debit again, betting is unblocked.
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockResolvedValueOnce({ balanceAfter: 9_000n });
    await preDebitSeamlessBet(betInput('locked-1', 'req-2'));
    expect(await getPlayerBettingBlockStatus('locked-1')).toBeNull();
  });

  it('expires the debit-time lock so the player can try again later', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('locked-2'));
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockRejectedValueOnce(
      new AppError(403, 'locked', undefined, 'HOST_WALLET_LOCKED'),
    );
    await expect(preDebitSeamlessBet(betInput('locked-2'))).rejects.toBeTruthy();
    expect(await getPlayerBettingBlockStatus('locked-2')).not.toBeNull();
    vi.setSystemTime(new Date('2026-12-15T10:00:31Z'));
    expect(await getPlayerBettingBlockStatus('locked-2')).toBeNull();
  });

  it('refuses disabled players before touching the host wallet', async () => {
    mocks.platformUserFindUnique.mockResolvedValue({ ...seamlessUser('off-1'), status: 'disabled' });
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(betInput('off-1'))).rejects.toMatchObject({ code: 'APP_DISABLED' });
    expect(debit).not.toHaveBeenCalled();
    expect(await getPlayerBettingBlockStatus('off-1')).toMatchObject({ code: 'APP_DISABLED' });
  });

  it('maps insufficient balance to a voided journal row with no coins taken', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('poor-1'));
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockRejectedValueOnce(
      new AppError(400, 'Insufficient wallet balance in host app', undefined, 'INSUFFICIENT_BALANCE'),
    );
    const input = betInput('poor-1');
    await expect(preDebitSeamlessBet(input)).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    expect(db.transfers.get(`game-bet:${input.betId}`).status).toBe('voided');
    expect(await getPlayerBettingBlockStatus('poor-1')).toBeNull();
  });
});

describe('BUG 1: idempotent, race-safe bet debits (journal reconciles with host)', () => {
  it('derives the same bet id for the same request and different ids for different requests', () => {
    const a = deterministicGreedyBetId('u', 'greedy.bet', 'req-1');
    expect(deterministicGreedyBetId('u', 'greedy.bet', 'req-1')).toBe(a);
    expect(deterministicGreedyBetId('u', 'greedy.bet', 'req-2')).not.toBe(a);
    expect(deterministicGreedyBetId('v', 'greedy.bet', 'req-1')).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('debit succeeded but response lost: the retry recovers the debit instead of charging twice', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('lost-1'));
    const host = makeHost(10_000n);
    const input = betInput('lost-1');
    const key = `game-bet:${input.betId}`;

    // Attempt 1: the host applies the debit but the answer never arrives and
    // the lookup cannot see it yet -> 504, journal row stays pending.
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockImplementationOnce(async () => {
      host.debit(key, input.amount);
      throw new AppError(504, 'Host wallet did not respond to bet debit. Transaction aborted safely.');
    });
    await expect(preDebitSeamlessBet(input)).rejects.toMatchObject({ statusCode: 504 });
    expect(db.transfers.get(key).status).toBe('pending');

    // Attempt 2 (client retries the same client_request_id): lookup finds it.
    const lookup = vi.spyOn(SeamlessWalletClient, 'checkRemoteTransaction').mockResolvedValue({ status: 'FOUND' } as never);
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    debit.mockClear();
    const prepaid = await preDebitSeamlessBet(input);

    expect(prepaid).toMatchObject({ idempotencyKey: key });
    expect(lookup).toHaveBeenCalledOnce();
    expect(debit).not.toHaveBeenCalled();
    expect(host.applied.size).toBe(1);
    expect(host.balance).toBe(9_000n);
    expect(db.transfers.get(key).host_confirmed_at).toBeInstanceOf(Date);
  });

  it('a retry of an already host-confirmed attempt reuses it without a second host call', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('conf-1'));
    const input = betInput('conf-1');
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockResolvedValueOnce({ balanceAfter: 9_000n, txId: 'tx-1' });
    await preDebitSeamlessBet(input);

    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    debit.mockClear();
    await expect(preDebitSeamlessBet(input)).resolves.toMatchObject({ balanceAfter: 9_000n, txId: 'tx-1' });
    expect(debit).not.toHaveBeenCalled();
  });

  it('never re-sends a debit for an attempt that was already refused or refunded', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('closed-1'));
    const input = betInput('closed-1');
    db.transfers.set(`game-bet:${input.betId}`, {
      idempotency_key: `game-bet:${input.betId}`,
      status: 'voided',
      amount: 1_000n,
      host_confirmed_at: null,
      host_balance_after: null,
      host_tx_id: null,
    });
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(input)).rejects.toMatchObject({ statusCode: 409 });
    expect(debit).not.toHaveBeenCalled();
  });

  it('double-click with the same request id: one host debit, and every journal row matches the host', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('dbl-1'));
    const host = makeHost(10_000n);
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockImplementation(async (_app, params) => {
      await new Promise((r) => setTimeout(r, 20));
      return host.debit(params.idempotencyKey, params.amount);
    });

    // Mirrors GreedyService.placeBet: serialized per player, then the bet
    // commits and its idempotency record is written.
    const place = (clientRequestId: string) =>
      withPlayerBetLock('dbl-1', async () => {
        const input = betInput('dbl-1', clientRequestId);
        const prepaid = await preDebitSeamlessBet(input);
        db.idempotency.set(`dbl-1|greedy.bet|${clientRequestId}`, { id: `rec-${clientRequestId}` });
        if (prepaid) db.transfers.get(prepaid.idempotencyKey).status = 'completed';
        return prepaid;
      });

    const [first, second, other] = await Promise.all([
      place('req-same'),
      place('req-same'),
      place('req-other'),
    ]);

    expect(first).not.toBeNull();
    expect(second).toBeNull(); // answered from the idempotency record, no debit
    expect(other).not.toBeNull();
    expect(host.applied.size).toBe(2);
    expect(host.balance).toBe(8_000n);

    // Reconciliation: confirmed journal rows == host debits, same amounts.
    const confirmed = [...db.transfers.values()].filter((t) => t.host_confirmed_at);
    expect(confirmed.map((t) => t.idempotency_key).sort()).toEqual([...host.applied.keys()].sort());
    const journalTotal = confirmed.reduce((sum, t) => sum + t.amount, 0n);
    const hostTotal = [...host.applied.values()].reduce((sum, v) => sum + v, 0n);
    expect(journalTotal).toBe(hostTotal);
  });

  it('serializes a player\'s bets even when Redis is unavailable', async () => {
    let running = 0;
    let maxRunning = 0;
    const job = async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 15));
      running -= 1;
    };
    await Promise.all([1, 2, 3].map(() => withPlayerBetLock('ser-1', job)));
    expect(maxRunning).toBe(1);
  });
});

describe('BUG 2: server phase sequence is strictly increasing', () => {
  it('orders every round status in its real progression', () => {
    const order = ['betting_open', 'betting_locked', 'result_ready', 'drawing', 'result_revealed', 'settling', 'settled', 'closed'];
    const seqs = order.map(greedyPhaseSequence);
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
  });
});

describe('BUG 4: today\'s round number (Asia/Dhaka day, same as Today\'s Leaderboard)', () => {
  type Round = { game_id: string; round_number: bigint; created_at: Date };
  const fakeDb = (rounds: Round[]) => ({
    greedyRound: {
      count: vi.fn(async ({ where }: any) =>
        rounds.filter(
          (r) =>
            r.game_id === where.game_id &&
            r.created_at >= where.created_at.gte &&
            r.created_at < where.created_at.lt &&
            r.round_number <= where.round_number.lte,
        ).length,
      ),
    },
  });

  // Dhaka midnight of 2026-12-15 is 2026-12-14T18:00:00Z.
  const rounds: Round[] = [
    { game_id: 'g', round_number: 233000n, created_at: new Date('2026-12-14T17:58:00Z') }, // 23:58 Dhaka, yesterday
    { game_id: 'g', round_number: 233001n, created_at: new Date('2026-12-14T17:59:59Z') }, // 23:59:59 Dhaka, yesterday
    { game_id: 'g', round_number: 233002n, created_at: new Date('2026-12-14T18:00:00Z') }, // 00:00 Dhaka, today
    { game_id: 'g', round_number: 233003n, created_at: new Date('2026-12-14T18:01:05Z') },
    { game_id: 'g', round_number: 233004n, created_at: new Date('2026-12-14T18:02:10Z') },
    { game_id: 'other', round_number: 9n, created_at: new Date('2026-12-14T18:01:00Z') },
  ];

  const numberOf = (n: bigint) => {
    const round = rounds.find((r) => r.round_number === n)!;
    return computeGreedyDailyRoundNumber(
      { gameId: 'g', roundNumber: n, roundCreatedAt: round.created_at },
      fakeDb(rounds),
    );
  };

  it('the first round after Dhaka midnight is #1 and later rounds count up without gaps', async () => {
    expect(await numberOf(233002n)).toBe(1);
    expect(await numberOf(233003n)).toBe(2);
    expect(await numberOf(233004n)).toBe(3);
  });

  it('a round that opened before midnight keeps yesterday\'s number while it finishes after midnight', async () => {
    expect(await numberOf(233001n)).toBe(2);
  });

  it('never shows the global round id', async () => {
    const value = await numberOf(233004n);
    expect(value).not.toBe(233004);
  });
});
