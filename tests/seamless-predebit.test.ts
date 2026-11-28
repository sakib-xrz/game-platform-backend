import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  platformUserFindUnique: vi.fn(),
  idempotencyFindUnique: vi.fn(),
  queryRaw: vi.fn(),
  transferCreateMany: vi.fn(),
  transferUpdateMany: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  default: {
    platformUser: { findUnique: mocks.platformUserFindUnique },
    idempotencyRecord: { findUnique: mocks.idempotencyFindUnique },
    seamlessWalletTransfer: { createMany: mocks.transferCreateMany, updateMany: mocks.transferUpdateMany },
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
    mocks.transferCreateMany.mockResolvedValue({ count: 1 });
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
    mocks.idempotencyFindUnique.mockResolvedValue({ id: 'rec-1' });
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    expect(await preDebitSeamlessBet(input('u2'))).toBeNull();
    expect(debit).not.toHaveBeenCalled();
  });

  it('refuses a closed round before touching the host wallet', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u3'));
    mocks.idempotencyFindUnique.mockResolvedValue(null);
    mocks.queryRaw.mockResolvedValue([{ open: false }]);
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet');
    await expect(preDebitSeamlessBet(input('u3'))).rejects.toMatchObject({ statusCode: 409 });
    expect(debit).not.toHaveBeenCalled();
    expect(mocks.transferCreateMany).not.toHaveBeenCalled();
  });

  it('journals, debits the host and marks it confirmed for an open round', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u4'));
    mocks.idempotencyFindUnique.mockResolvedValue(null);
    mocks.queryRaw.mockResolvedValue([{ open: true }]);
    const debit = vi.spyOn(SeamlessWalletClient, 'debitRemoteBet').mockResolvedValue({ balanceAfter: 1500n, txId: 'tx-9' });

    const result = await preDebitSeamlessBet(input('u4'));

    expect(mocks.transferCreateMany).toHaveBeenCalledOnce();
    expect(debit).toHaveBeenCalledOnce();
    expect(mocks.transferUpdateMany).toHaveBeenCalledOnce();
    expect(result).toEqual({ idempotencyKey: expect.any(String), balanceAfter: 1500n, txId: 'tx-9' });
  });

  it('rejects unknown round tables', async () => {
    mocks.platformUserFindUnique.mockResolvedValue(seamlessUser('u5'));
    mocks.idempotencyFindUnique.mockResolvedValue(null);
    await expect(preDebitSeamlessBet({ ...input('u5'), roundTable: 'users; drop' })).rejects.toThrow('Unknown bet round table');
  });
});
