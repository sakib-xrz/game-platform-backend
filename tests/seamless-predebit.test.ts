import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  platformUserFindUnique: vi.fn(),
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  transferUpdateMany: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  default: {
    platformUser: { findUnique: mocks.platformUserFindUnique },
    seamlessWalletTransfer: { updateMany: mocks.transferUpdateMany },
    $executeRaw: mocks.executeRaw,
    $queryRaw: mocks.queryRaw,
  },
}));

import { SeamlessWalletClient } from '@/modules/platform-integration/seamless-wallet.client';
import {
  invalidateAllUserWalletCache,
  preDebitSeamlessBet,
} from '@/modules/platform-integration/seamless-wallet.services';

const seamlessUser = (id: string) => ({
  id,
  external_user_id: `ext-${id}`,
  platform_app: {
    id: 'app-1',
    app_name: 'Host',
    app_key: 'key',
    package_name: 'com.host',
    wallet_mode: 'seamless',
    wallet_base_url: 'https://host.invalid',
    signing_secret: 'secret',
    signing_secret_previous: null,
  },
});

const openRound = (over: Record<string, unknown> = {}) => [{
  open: true,
  min_bet: 100n,
  max_single_bet: 10_000n,
  max_round_bet: 50_000n,
  committed: 0n,
  in_flight: 0n,
  ...over,
}];

const input = (userId: string) => ({
  userId,
  amount: 500n,
  betId: 'bet-1',
  gameCode: 'GREEDY',
  roundId: 'round-1',
  roundTable: 'greedy_rounds',
  idempotencyScope: 'greedy.bet',
  clientRequestId: 'req-1',
});

describe('preDebitSeamlessBet', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.values(mocks).forEach((mock) => mock.mockReset());
    invalidateAllUserWalletCache();
    mocks.executeRaw.mockResolvedValue(1);
    mocks.transferUpdateMany.mockResolvedValue({ count: 1 });
  });

  it('does nothing for local-wallet players', async () => {
    mocks.platformUserFindUnique.mockResolvedValue({ id: 'u1', external_user_id: 'x', platform_app: null });
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    expect(await preDebitSeamlessBet(input('u1'))).toBeNull();
    expect(debit).not.toHaveBeenCalled();
  });

  it('never debits again for a replayed request', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u2'));
    mocks.queryRaw.mockResolvedValue([{ replay: true, open: null }]);
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    expect(await preDebitSeamlessBet(input('u2'))).toBeNull();
    expect(debit).not.toHaveBeenCalled();
  });

  it('refuses a closed round before touching the host wallet', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u3'));
    mocks.queryRaw.mockResolvedValue([{ open: false }]);
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(input('u3'))).rejects.toMatchObject({ statusCode: 409 });
    expect(debit).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('journals, debits the host and marks it confirmed for an open round', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u4'));
    mocks.queryRaw.mockResolvedValue(openRound());
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockResolvedValue({ balanceAfter: 1500n, txId: 'tx-9' });

    const result = await preDebitSeamlessBet(input('u4'));

    expect(mocks.queryRaw).toHaveBeenCalledOnce();
    const preflight = mocks.queryRaw.mock.calls[0]![0];
    expect(preflight.text).toContain('LEFT JOIN idempotency_records');
    expect(preflight.text).toContain('LEFT JOIN seamless_wallet_transfers');
    expect(preflight.values.slice(0, 4)).toEqual(['u4', 'greedy.bet', 'req-1', 'game-bet:bet-1']);
    expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
    const [insert, confirm] = mocks.executeRaw.mock.calls.map(([sql]) => sql);
    expect(insert.text).toContain('INSERT INTO seamless_wallet_transfers');
    expect(insert.text).toContain('ON CONFLICT DO NOTHING');
    expect(insert.values.slice(1, 10)).toEqual([
      'game-bet:bet-1', 'game_bet', 'app-1', 'u4', 'ext-u4', 500n, 'GREEDY', 'round-1', 'bet-1',
    ]);
    expect(insert.values[10].getTime() - insert.values[11].getTime()).toBe(180_000);
    expect(debit).toHaveBeenCalledOnce();
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(debit.mock.invocationCallOrder[0]!);
    expect(mocks.executeRaw.mock.invocationCallOrder[1]).toBeGreaterThan(debit.mock.invocationCallOrder[0]!);
    expect(confirm.text).toContain("AND direction = 'debit'");
    expect(confirm.values).toEqual([expect.any(Date), 'tx-9', 1500n, expect.any(Date), 'game-bet:bet-1']);
    expect(result).toEqual({ idempotencyKey: expect.any(String), balanceAfter: 1500n, txId: 'tx-9' });
  });

  it('does not call the host if the journal insert fails', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u10'));
    mocks.queryRaw.mockResolvedValue(openRound());
    mocks.executeRaw.mockRejectedValueOnce(Error('database offline'));
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(input('u10'))).rejects.toThrow('database offline');
    expect(debit).not.toHaveBeenCalled();
  });

  it('rechecks the round if a host lookup took the request past closing', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('recovery'));
    mocks.queryRaw.mockResolvedValueOnce(openRound({ status: 'pending' }))
      .mockResolvedValueOnce([{ open: false }]);
    vi.spyOn(SeamlessWalletClient, 'checkRemoteTransaction').mockResolvedValue({ status: 'NOT_FOUND' });
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(input('recovery'))).rejects.toMatchObject({ statusCode: 409 });
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2);
    expect(debit).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('stops seamless bets 0.5s before betting ends', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u6'));
    mocks.queryRaw.mockResolvedValue([{ open: false }]);
    await expect(preDebitSeamlessBet(input('u6'))).rejects.toMatchObject({ statusCode: 409 });
    const sql = mocks.queryRaw.mock.calls[0]![0];
    expect(sql.strings.join('?')).toContain('make_interval(secs =>');
    expect(sql.values).toContain(0.5);
  });

  it('refuses a bet over the round limit (committed + in-flight) before touching the host wallet', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u7'));
    mocks.queryRaw.mockResolvedValue(openRound({ committed: 49_000n, in_flight: 600n }));
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(input('u7'))).rejects.toMatchObject({
      statusCode: 400,
      message: 'Maximum round bet limit exceeded',
    });
    expect(debit).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('allows a bet that exactly reaches the round limit', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u8'));
    mocks.queryRaw.mockResolvedValue(openRound({ committed: 49_000n, in_flight: 500n }));
    vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockResolvedValue({});
    await expect(preDebitSeamlessBet(input('u8'))).resolves.toMatchObject({ idempotencyKey: expect.any(String) });
  });

  it('refuses a bet outside min/max single bet before touching the host wallet', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u9'));
    mocks.queryRaw.mockResolvedValue(openRound({ min_bet: 1_000n }));
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(input('u9'))).rejects.toMatchObject({ statusCode: 400 });
    expect(debit).not.toHaveBeenCalled();
  });

  it('rejects unknown round tables', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u5'));
    await expect(preDebitSeamlessBet({ ...input('u5'), roundTable: 'users; drop' })).rejects.toThrow('Unknown bet round table');
  });
});
