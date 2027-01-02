import { refreshBotIdentityCache, warmBotNames } from '@/modules/game-bot/bot-identity';
import http from 'http';
import app from '@/app';
import config from '@/config';
import prisma from '@/lib/prisma';
import { connectRedis, disconnectRedis } from '@/infrastructure/redis/redis.client';
import { initializeSocket } from '@/infrastructure/socket/socket';
import { startOutboxWorker, stopOutboxWorker } from '@/workers/outbox.worker';
import { startAuditRetentionWorker, stopAuditRetentionWorker } from '@/workers/audit-retention.worker';
import { startOpsAlertWorker, stopOpsAlertWorker } from '@/workers/ops-alert.worker';
import { startDebitConnections } from '@/modules/platform-integration/wallet-debit-transport';
import { startPlayerTimings } from '@/middlewares/player-timing';
import { warmHistoryCounts } from '@/modules/round-history/history-prefix';
import { logger } from '@/utils/logger';

let shutting_down = false;

const start = async (): Promise<void> => {
  await prisma.$connect();
  await connectRedis();
  await Promise.all([warmBotNames(), refreshBotIdentityCache()]);

  const http_server = http.createServer(app);
  const io = initializeSocket(http_server);
  const playerTimings = startPlayerTimings();
  const stopDebitConnections = startDebitConnections();
  startOutboxWorker();
  startAuditRetentionWorker();
  startOpsAlertWorker();

  http_server.listen(config.port, () => {
    logger.info('api_server_started', { port: config.port, env: config.node_env });
    void warmHistoryCounts().catch((error) => logger.warn('history_warmup_failed', { error }));
  });

  const shutdown = async (signal: string): Promise<void> => {
    if (shutting_down) return;
    shutting_down = true;
    logger.info('api_server_shutting_down', { signal });
    clearInterval(playerTimings);
    stopDebitConnections();
    stopOutboxWorker();
    stopAuditRetentionWorker();
    stopOpsAlertWorker();
    io.disconnectSockets(true);
    http_server.close(async () => {
      await disconnectRedis();
      await prisma.$disconnect();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
};

process.on('uncaughtException', (error) => {
  logger.error('uncaught_exception', { error });
  process.exit(1);
});

process.on('unhandledRejection', (error) => {
  logger.error('unhandled_rejection', { error });
});

start().catch(async (error) => {
  logger.error('api_server_start_failed', { error });
  await prisma.$disconnect();
  process.exit(1);
});
