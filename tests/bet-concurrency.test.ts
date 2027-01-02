import { beforeEach, expect, it, vi } from 'vitest';

const { execute, transaction, operations } = vi.hoisted(() => {
  const operations: string[] = [];
  const execute = vi.fn(async () => { operations.push('lock'); });
  return {
    execute, operations,
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>, _options: unknown) =>
      fn({ $executeRaw: execute })),
  };
});

vi.mock('@/lib/prisma', () => ({ default: { $transaction: transaction } }));
import { finishBet } from '@/modules/greedy/bet-writes';
import type { Prisma } from '@/generated/prisma/client';
import { withBetTransaction, withSerializableRetry } from '@/modules/greedy/greedy.utils';
import { deliverCreditBatch } from '@/modules/platform-integration/seamless-transfer.services';

beforeEach(() => { operations.length = 0; vi.clearAllMocks(); });

it('locks the player before reading exposure, and keeps worker isolation unchanged', async () => {
  await withBetTransaction('test-user', async () => { operations.push('read'); });
  expect(operations).toEqual(['lock', 'read']);
  expect(execute.mock.calls[0]).toContain('test-user');
  expect(transaction.mock.calls[0]?.[1]).toMatchObject({ isolationLevel: 'ReadCommitted' });
  await withSerializableRetry(async () => undefined);
  expect(transaction.mock.calls[1]?.[1]).toMatchObject({ isolationLevel: 'Serializable' });
  expect(execute).toHaveBeenCalledOnce();
});

it('limits simultaneous credits and preserves each player’s order', async () => {
  const active = new Set<string>();
  const delivered: number[] = [];
  let max = 0;
  const rows = Array.from({ length: 40 }, (_, id) => ({ id, user_id: String(id % 20) }));
  await deliverCreditBatch(rows, async ({ id, user_id }) => {
    expect(active.has(user_id)).toBe(false);
    active.add(user_id);
    max = Math.max(max, active.size);
    await Promise.resolve();
    delivered.push(id);
    active.delete(user_id);
  });
  expect(max).toBe(16);
  expect(new Set(delivered).size).toBe(rows.length);
  for (let id = 0; id < 20; id++) {
    expect(delivered.indexOf(id)).toBeLessThan(delivered.indexOf(id + 20));
  }
});

it('waits for other claimed credits even if a delivery throws', async () => {
  const done: string[] = [];
  await expect(deliverCreditBatch([{ user_id: 'a' }, { user_id: 'b' }], async row => {
    if (row.user_id === 'a') throw Error('database unavailable');
    await Promise.resolve();
    done.push(row.user_id);
  })).rejects.toThrow('Credit delivery failed');
  expect(done).toEqual(['b']);
});

it('aborts a bet when the receipt did not publish the complete set of events', async () => {
  const tx = { $executeRaw: vi.fn(async () => 0) } as unknown as Prisma.TransactionClient;
  await expect(finishBet(tx, 'request', { amount: '10' }, [{
    aggregate_type: 'greedy_bet', aggregate_id: 'test', event_type: 'greedy.bet.accepted',
    socket_room: 'user:test', payload: { amount: '10' },
  }])).rejects.toThrow('Incomplete bet receipt');
});
