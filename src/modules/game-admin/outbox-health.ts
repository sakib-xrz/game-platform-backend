import { OutboxStatus } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';

export type OutboxScope = 'all' | 'alerts';
type Counts = Record<string, number>;

let fullScan: Promise<Counts> | undefined;

const allStatuses = async (): Promise<Counts> => {
  const rows = await prisma.outboxEvent.groupBy({
    by: ['status'],
    _count: { _all: true },
  });
  return Object.fromEntries(rows.map((row) => [row.status, row._count._all]));
};

export const getOutboxCounts = async (scope: OutboxScope): Promise<Counts> => {
  // The periodic alert checks only inspect failed deliveries. Use the leading
  // status key of (status, available_at), regardless of the size of the archive.
  if (scope === 'alerts') {
    const failed = await prisma.outboxEvent.count({ where: { status: OutboxStatus.failed } });
    return { failed };
  }

  // Keep exact totals for explicit admin requests. Concurrent dashboards share
  // one running query across games, never a previously completed result.
  fullScan ??= allStatuses().finally(() => { fullScan = undefined; });
  return fullScan;
};
