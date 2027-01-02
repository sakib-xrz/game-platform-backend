import { beforeEach, describe, expect, it, vi } from 'vitest';

const { prismaMock, emit, to } = vi.hoisted(() => {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  return {
    emit,
    to,
    prismaMock: {
      $queryRaw: vi.fn(),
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

import { startOutboxWorker, stopOutboxWorker, wakeOutbox } from '@/workers/outbox.worker';

const event = (id: string, attempt_count = 1, offsetMs = 0) => ({
  created_at: new Date(Date.UTC(2026, 11, 30, 10, 0, 0) + offsetMs),
  id,
  event_type: `game.${id}`,
  socket_room: id === 'c' ? null : 'room:1',
  payload: { n: id },
  attempt_count,
});

// Stale-claim release is throttled, so find the publish call by its payload.
const publishCall = () =>
  prismaMock.outboxEvent.updateMany.mock.calls
    .map(([args]) => args)
    .find((args) => args.data.status === 'published');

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

  it('coalesces committed bet notifications before the next poll', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([event('fast')]);
    startOutboxWorker();
    try {
      await flush();
      wakeOutbox();
      wakeOutbox();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await flush();
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenCalledWith('game.fast', { event_id: 'fast', n: 'fast' });
    } finally {
      stopOutboxWorker();
    }
  });

  it('claims a batch, emits in creation order and marks it published in one query', async () => {
    // RETURNING order is not guaranteed: the worker sorts by created_at.
    prismaMock.$queryRaw.mockResolvedValueOnce([event('c', 1, 2), event('a', 1, 0), event('b', 1, 1)]);

    startOutboxWorker();
    await flush();
    stopOutboxWorker();

    expect(emit.mock.calls.map(([type]) => type)).toEqual(['game.a', 'game.b', 'game.c']);
    expect(emit.mock.calls[0]![1]).toEqual({ event_id: 'a', n: 'a' });
    expect(to).toHaveBeenCalledWith('room:1');

    // Tagged template: strings first, then values (the claim token).
    const [, token] = prismaMock.$queryRaw.mock.calls[0]!;
    const claim = prismaMock.$queryRaw.mock.calls[0]![0].join('?');
    expect(claim).toContain('FOR UPDATE SKIP LOCKED');
    expect(claim).toMatch(/WHERE ctid IN \(\s*SELECT ctid FROM "outbox_events"/);

    const publish = publishCall();
    expect(publish.where).toEqual({ id: { in: ['a', 'b', 'c'] }, locked_by: token });
    expect(publish.data.status).toBe('published');
    expect(prismaMock.outboxEvent.update).not.toHaveBeenCalled();
  });

  it('retries only the event whose emit failed, with the same backoff as before', async () => {
    emit.mockImplementation((type: string) => {
      if (type === 'game.b') throw new Error('boom');
    });
    prismaMock.$queryRaw.mockResolvedValueOnce([event('a', 1, 0), event('b', 3, 1)]);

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
    const publish = publishCall();
    expect(publish.where.id.in).toEqual(['a']);
    emit.mockReset();
  });
});

it('batches only public bets for the same room and never crosses the result', async () => {
  const { groupPublicBets } = await import('@/workers/outbox.worker');
  const bet = (id: string) => ({
    ...event(id), socket_room: 'game:lucky-77', event_type: 'lucky_77.bet.placed',
  });
  const groups = groupPublicBets([
    bet('first'),
    { ...event('private'), socket_room: 'user:one', event_type: 'wallet.balance.updated' },
    bet('second'),
    { ...event('result'), socket_room: 'game:lucky-77', event_type: 'lucky_77.round.result' },
    bet('next'),
  ]);
  expect(groups.map(group => group.map(item => item.id))).toEqual([
    ['private'], ['first', 'second'], ['result'], ['next'],
  ]);
});

it('packs identical fields only and retains mixed-version event shapes', async () => {
  const { packPublicBets } = await import('@/workers/outbox.worker');
  const batch = Array.from({ length: 500 }, (_, i) => ({
    round_id: 'round-123456789', option_id: 'chosen-option', user_id: String(i),
    total_amount: '9007199254740993', display_name: null,
  }));
  const packed = packPublicBets(batch);
  expect(packed).toMatchObject({ fields: ['user_id'], common: { total_amount: '9007199254740993' } });
  expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(batch).length / 2);
  expect(packPublicBets([batch[0]!, { legacy: true }])).toEqual([batch[0], { legacy: true }]);
});
