import httpStatus from 'http-status';
import type { Prisma } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { writeAdminAudit, type AdminAuditContext } from '@/modules/admin/admin.services';
import {
  DEFAULT_BOT_POLICY,
  invalidateGameBotPolicyCache,
  toBotPolicyConfig,
  type GameBotPolicyConfig,
} from '@/modules/game-bot/bot-policy';
import { toJsonSafe } from '@/utils/json-safe';
import { botPolicySchema, type BotPolicyUpdateBody } from './bot-policy-admin.validation';
import type { HouseProfitGameCode } from './house-profit.validation';

const AUDIT_ENTITY = 'game_bot_policy';

export const getEffectiveBotPolicy = async (game_code: HouseProfitGameCode) => {
  const rows = await prisma.gameBotPolicy.findMany({ where: { code: { in: [game_code, 'default'] } } });
  const own = rows.find((row) => row.code === game_code);
  const shared = rows.find((row) => row.code === 'default');
  const row = own ?? shared;
  return {
    game_code,
    source: own ? (game_code === 'default' ? 'default' : 'game') : shared ? 'default' : 'built_in',
    inherited: game_code !== 'default' && !own,
    updated_at: own?.updated_at ?? null,
    policy: row ? toBotPolicyConfig(row) : DEFAULT_BOT_POLICY,
  } as const;
};

const asJson = (policy: GameBotPolicyConfig) => toJsonSafe(policy) as unknown as Prisma.InputJsonObject;

const update = async (game_code: HouseProfitGameCode, body: BotPolicyUpdateBody, context: AdminAuditContext) => {
  if (!context.admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');
  if (body.reset_to_default && game_code === 'default') {
    throw new AppError(httpStatus.BAD_REQUEST, 'The default config cannot be reset to itself');
  }
  const current = await getEffectiveBotPolicy(game_code);
  const next = body.reset_to_default ? null : botPolicySchema.parse({ ...current.policy, ...(body.policy ?? {}) });

  await prisma.$transaction(async (tx) => {
    if (next) {
      await tx.gameBotPolicy.upsert({ where: { code: game_code }, create: { code: game_code, ...next }, update: next });
    } else {
      await tx.gameBotPolicy.deleteMany({ where: { code: game_code } });
    }
    await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
      action: 'game_bot_policy.updated',
      entity_type: AUDIT_ENTITY,
      entity_id: game_code,
      old_values: { ...asJson(current.policy), inherited: current.inherited },
      new_values: next ? { ...asJson(next), reason: body.reason } : { reset_to_default: true, reason: body.reason },
    });
  });
  invalidateGameBotPolicyCache();
  return getEffectiveBotPolicy(game_code);
};

const history = async (game_code: HouseProfitGameCode) =>
  prisma.auditLog.findMany({
    where: { entity_type: AUDIT_ENTITY, entity_id: game_code },
    orderBy: { created_at: 'desc' },
    take: 50,
    select: {
      id: true,
      action: true,
      actor_role: true,
      old_values: true,
      new_values: true,
      created_at: true,
      admin_user: { select: { id: true, email: true, display_name: true } },
    },
  });

export default { getEffectiveBotPolicy, update, history };
