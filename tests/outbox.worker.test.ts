import { beforeEach, describe, expect, it, vi } from 'vitest';

const { prismaMock, emit, to } = vi.hoisted(() => {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  return {
    emit,
    to,
    prismaMock: {
      outboxEvent: {
        updateMany: vi.fn(),
        findMany: vi.fn(),
        update: vi.fn(),
      },
    },
  };
});

vi.mock('@/lib/prisma', () => ({ default: prismaMock }));
vi.mock('@/infrastructure/socket/socket', () => ({
  getSocketServer: () => ({ to, emit }),
}));
vi.mock('@/config', () => ({ default: { outbox_poll_ms: 60_000 } }));
vi.mock('@/utils/logger', () => ({ logger: { error: vi.fn() } }));

import { startOutboxWorker, stopOutboxWorker } from '@/workers/outbox.worker';

const event = (id: string, attempt_count = 1) => ({
  id,
  event_type: `game.${id}`,
  socket_room: id === 'c' ? null : 'room:1',
  payload: { n: id },
  attempt_count,
});

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('outbox worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.outboxEvent.updateMany.mockResolvedValue({ count: 3 });
    prismaMock.outboxEvent.update.mockResolvedValue({});
  });

  it('claims a batch, emits in creation order and marks it published in one query', async () => {
    prismaMock.outboxEvent.findMany
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }, { id: 'c' }])
      .mockResolvedValueOnce([event('a'), event('b'), event('c')]);

    startOutboxWorker();
    await flush();
    stopOutboxWorker();

    expect(emit.mock.calls.map(([type]) => type)).toEqual(['game.a', 'game.b', 'game.c']);
    expect(emit.mock.calls[0]![1]).toEqual({ event_id: 'a', n: 'a' });
    expect(to).toHaveBeenCalledWith('room:1');

    const claim = prismaMock.outboxEvent.updateMany.mock.calls[1]![0];
    expect(claim.where.id.in).toEqual(['a', 'b', 'c']);
    expect(claim.where.status).toBe('pending');
    const token = claim.data.locked_by;

    const publish = prismaMock.outboxEvent.updateMany.mock.calls[2]![0];
    expect(publish.where).toEqual({ id: { in: ['a', 'b', 'c'] }, locked_by: token });
    expect(publish.data.status).toBe('published');
    expect(prismaMock.outboxEvent.update).not.toHaveBeenCalled();
  });

  it('retries only the event whose emit failed, with the same backoff as before', async () => {
    emit.mockImplementation((type: string) => {
      if (type === 'game.b') throw new Error('boom');
    });
    prismaMock.outboxEvent.findMany
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
      .mockResolvedValueOnce([event('a'), event('b', 3)]);

    startOutboxWorker();
    await flush();
    stopOutboxWorker();

    const retry = prismaMock.outboxEvent.update.mock.calls[0]![0];
    expect(retry.where).toEqual({ id: 'b' });
    expect(retry.data.status).toBe('pending');
    // Two earlier attempts -> 500 * 2^2 ms.
    const delay = retry.data.available_at.getTime() - Date.now();
    expect(delay).toBeGreaterThan(1_500);
    expect(delay).toBeLessThanOrEqual(2_000);
    const publish = prismaMock.outboxEvent.updateMany.mock.calls[2]![0];
    expect(publish.where.id.in).toEqual(['a']);
    emit.mockReset();
  });
});
