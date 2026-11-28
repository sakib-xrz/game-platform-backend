import { OpsAlertSeverity, OpsAlertStatus, type Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { redisClient } from '@/infrastructure/redis/redis.client';
import { getTodayDateString, type SteeringDecision } from '@/modules/game-bot/profit-steering.service';
import { logger } from '@/utils/logger';

export const steeringLastKey = (game_code: string) => `house:steering:last:${game_code}`;
export const steeringModesKey = (game_code: string, date: string) =>
  `house:steering:modes:${game_code}:${date}`;

/** Same alert source each game's admin ops panel already lists. */
const alertSource = (game_code: string) => `${game_code}-ops`;

/**
 * Remember the latest steering decision per game (for the admin live view)
 * and raise one critical alert per game per day when the daily loss limit
 * freezes payouts. Never throws: telemetry must not break a round.
 */
export const recordSteeringDecision = async (
  game_code: string,
  decision: SteeringDecision,
): Promise<void> => {
  const today = getTodayDateString();
  try {
    if (redisClient.isReady) {
      const modes_key = steeringModesKey(game_code, today);
      await Promise.all([
        redisClient.hSet(steeringLastKey(game_code), {
          mode: decision.mode,
          reason: decision.reason,
          target_human_win_rate: String(decision.target_human_win_rate),
          max_allowed_human_payout: decision.max_allowed_human_payout.toString(),
          decided_at: new Date().toISOString(),
        }),
        redisClient.hIncrBy(modes_key, decision.mode, 1),
        redisClient.expire(modes_key, 3 * 24 * 60 * 60),
      ]);
    }
  } catch (error) {
    logger.warn('steering_telemetry_failed', { game_code, error });
  }

  if (decision.mode !== 'CIRCUIT_BREAKER_EMERGENCY') return;
  try {
    const dedupe_key = `house_profit:circuit_breaker:${game_code}:${today}`;
    const metadata = { game_code, business_date: today, reason: decision.reason } as Prisma.InputJsonObject;
    await prisma.opsAlert.upsert({
      where: { dedupe_key },
      create: {
        code: 'HOUSE_DAILY_LOSS_LIMIT_HIT',
        severity: OpsAlertSeverity.critical,
        status: OpsAlertStatus.open,
        message: `Daily loss limit reached for ${game_code}; player payouts are frozen until the next business day`,
        source: alertSource(game_code),
        dedupe_key,
        metadata,
      },
      update: { last_seen_at: new Date(), metadata },
    });
  } catch (error) {
    logger.warn('steering_alert_failed', { game_code, error });
  }
};
