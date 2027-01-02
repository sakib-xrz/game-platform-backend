import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';

const mock = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(async (sql: Prisma.Sql) => [{
      wallet_id: 'wallet', balance_before: 100n, balance_after: sql.values[6], version: 8,
    }]),
    $executeRaw: vi.fn(async () => 1),
    outboxEvent: { create: vi.fn() },
  };
  return {
    tx,
    db: {
      platformUser: { findUnique: vi.fn(async () => ({
        external_user_id: 'remote', status: 'active', platform_app: {
          id: 'app', wallet_mode: 'seamless', wallet_base_url: 'https://wallet.test',
          signing_secret: 'test-only', package_name: 'fixture',
        },
      })) },
      $transaction: vi.fn(async (fn: (arg: typeof tx) => Promise<void>) => fn(tx)),
    },
  };
});
vi.mock('@/lib/prisma', () => ({ default: mock.db }));
vi.mock('@/infrastructure/redis/redis.client', () => ({ redisClient: { isReady: false } }));
vi.mock('@/utils/logger', () => ({ logger: { warn: vi.fn() } }));

import {
  processSeamlessBetDebit, withSeamlessBetLock,
} from '@/modules/platform-integration/seamless-wallet.services';

function commit(balanceAfter: bigint, fail = false) {
  const prepaid = { idempotencyKey: 'game-bet:example', balanceAfter };
  return withSeamlessBetLock('player', prepaid, async () => {
    const receipt = await processSeamlessBetDebit(mock.tx as unknown as Prisma.TransactionClient, {
      userId: 'player', betId: 'example', gameCode: 'TEEN_PATTI', gameId: 'game',
      roundId: 'round', clientRequestId: 'request', amount: 10n, prepaid,
    });
    if (fail) throw new Error('rolled back');
    return receipt;
  });
}

describe('display balance after out-of-order wallet responses', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ balance: 90 })));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('refuses a missing or already reversed host debit and schedules no correction', async () => {
    mock.tx.$queryRaw.mockResolvedValueOnce([]);
    await expect(commit(110n)).rejects.toThrow('No matching confirmed wallet debit');
    await vi.advanceTimersByTimeAsync(500);
    expect(fetch).not.toHaveBeenCalled();
    expect(mock.tx.outboxEvent.create).not.toHaveBeenCalled();
  });

  it('does not query the wallet after a normal debit or a rollback', async () => {
    await commit(90n);
    await expect(commit(110n, true)).rejects.toThrow('rolled back');
    await vi.advanceTimersByTimeAsync(500);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('coalesces checks outside the bet path and publishes one versioned correction', async () => {
    await commit(120n);
    await commit(110n);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'https://wallet.test/internal/wallet/remote/balance', expect.objectContaining({ method: 'GET' }),
    );
    expect(mock.tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mock.tx.outboxEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        event_type: 'wallet.balance.updated', socket_room: 'user:player',
        payload: expect.objectContaining({ wallet_version: 9, balance: '90' }),
      }),
    });
    expect(mock.tx.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('does not publish when the guarded update skips a newer or pending transaction', async () => {
    mock.tx.$executeRaw.mockResolvedValueOnce(0);
    await commit(110n);
    await vi.advanceTimersByTimeAsync(500);
    expect(mock.tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(mock.tx.outboxEvent.create).not.toHaveBeenCalled();
  });

  it.each([{}, { balance: 110 }, { balance: 0, locked: true }, { balance: 'invalid' }])(
    'ignores missing, unchanged, locked or invalid balances (%j)', async (reply) => {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json(reply)));
      await commit(110n);
      await vi.advanceTimersByTimeAsync(500);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(mock.db.$transaction).not.toHaveBeenCalled();
    },
  );
});
