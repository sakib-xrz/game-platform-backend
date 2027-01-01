import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getOutboxCounts } from '@/modules/game-admin/outbox-health';

const outboxEvent = vi.hoisted(() => ({ count: vi.fn(), groupBy: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ default: { outboxEvent } }));

describe('outbox health queries', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('counts only failed events on the periodic path, including recovery to zero', async () => {
    outboxEvent.count.mockResolvedValueOnce(3).mockResolvedValueOnce(0);
    expect(await getOutboxCounts('alerts')).toEqual({ failed: 3 });
    expect(await getOutboxCounts('alerts')).toEqual({ failed: 0 });
    expect(outboxEvent.count).toHaveBeenCalledWith({ where: { status: 'failed' } });
    expect(outboxEvent.groupBy).not.toHaveBeenCalled();
  });

  it('shares only concurrent admin scans and never waits for one to check alerts', async () => {
    let finish!: (rows: unknown[]) => void;
    const scan = new Promise<unknown[]>((resolve) => { finish = resolve; });
    outboxEvent.groupBy.mockReturnValueOnce(scan).mockResolvedValueOnce([]);
    outboxEvent.count.mockResolvedValueOnce(1);
    const a = getOutboxCounts('all');
    const b = getOutboxCounts('all');
    expect(await getOutboxCounts('alerts')).toEqual({ failed: 1 });
    finish([{ status: 'published', _count: { _all: 200 } }]);
    expect(await Promise.all([a, b])).toEqual([{ published: 200 }, { published: 200 }]);
    expect(outboxEvent.groupBy).toHaveBeenCalledTimes(1);
    expect(await getOutboxCounts('all')).toEqual({});
  });

  it('allows a fresh query after a failure', async () => {
    outboxEvent.groupBy.mockRejectedValueOnce(new Error('transient')).mockResolvedValueOnce([]);
    await expect(getOutboxCounts('all')).rejects.toThrow('transient');
    expect(await getOutboxCounts('all')).toEqual({});
  });
});
