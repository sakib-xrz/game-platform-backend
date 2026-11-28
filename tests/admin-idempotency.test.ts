import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdempotencyStatus } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import { stableRequestHash } from '@/utils/hash';

const makeReq = () =>
  ({
    admin: { id: 'admin-1' },
    method: 'PUT',
    originalUrl: '/api/v1/admin/games/house-profit/config/greedy',
    body: { reason: 'tune' },
    header: (name: string) => (name.toLowerCase() === 'idempotency-key' ? 'key-1' : undefined),
  }) as any;

const makeRes = () => {
  const res: any = { statusCode: 200 };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn(() => res);
  return res;
};

const hashFor = (req: any) =>
  stableRequestHash({ method: req.method, path: req.originalUrl.split('?')[0], body: req.body, file: undefined });

describe('requireAdminIdempotency', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lets a previously failed request run again with the same key', async () => {
    const req = makeReq();
    vi.spyOn(prisma.adminIdempotencyRecord, 'findUnique').mockResolvedValue({
      id: 'rec-1', request_hash: hashFor(req), status: IdempotencyStatus.failed, http_status: 500, response_body: { message: 'boom' },
    } as any);
    const claim = vi.spyOn(prisma.adminIdempotencyRecord, 'updateMany').mockResolvedValue({ count: 1 } as any);
    const res = makeRes();
    const next = vi.fn();

    await requireAdminIdempotency('test.scope')(req, res, next);

    expect(claim).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalledWith(500);
  });

  it('replays a completed response instead of running again', async () => {
    const req = makeReq();
    vi.spyOn(prisma.adminIdempotencyRecord, 'findUnique').mockResolvedValue({
      id: 'rec-1', request_hash: hashFor(req), status: IdempotencyStatus.completed, http_status: 202, response_body: { ok: true },
    } as any);
    const res = makeRes();
    const next = vi.fn();

    await requireAdminIdempotency('test.scope')(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });

  it('returns a conflict when two first attempts race on the same key', async () => {
    const req = makeReq();
    const { Prisma } = await import('@/generated/prisma/client');
    vi.spyOn(prisma.adminIdempotencyRecord, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.adminIdempotencyRecord, 'create').mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );
    const next = vi.fn();

    await requireAdminIdempotency('test.scope')(req, makeRes(), next);

    const error = next.mock.calls[0]?.[0];
    expect(error?.statusCode).toBe(409);
  });
});
