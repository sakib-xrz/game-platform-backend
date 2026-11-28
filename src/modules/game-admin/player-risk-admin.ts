import express, { type Request, type Response } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { requireAdminPermission } from '@/middlewares/admin-permission';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import validateRequest from '@/middlewares/validate-request';
import catchAsync from '@/utils/catch-async';
import sendResponse from '@/utils/send-response';
import { toJsonSafe } from '@/utils/json-safe';
import { requestAuditContext } from '@/modules/admin/admin.request';
import { writeAdminAudit, type AdminAuditContext } from '@/modules/admin/admin.services';
import { getGameHouseProfitConfig, getPlayerWindowNet } from '@/modules/game-bot/profit-steering.service';
import type { Prisma } from '@/generated/prisma/client';

const userParams = z.object({ user_id: z.string().trim().min(1).max(128) });

export const playerRiskParamSchema = z.object({ params: userParams });

export const playerRiskResetSchema = z.object({
  params: userParams,
  body: z
    .object({
      reset_cooling: z.boolean().optional(),
      reset_win_streak: z.boolean().optional(),
      reset_jackpot_lock: z.boolean().optional(),
      reset_lifetime_net: z.boolean().optional(),
      reason: z.string().trim().min(3).max(500),
    })
    .strict()
    .refine(
      (value) => value.reset_cooling || value.reset_win_streak || value.reset_jackpot_lock || value.reset_lifetime_net,
      { path: ['reset_cooling'], message: 'Choose at least one thing to reset' },
    ),
});

type ResetBody = z.infer<typeof playerRiskResetSchema>['body'];

const EMPTY_STATE = {
  cooling_remaining: 0,
  win_streak: 0,
  jackpot_cooldown_remaining: 0,
  lifetime_wagered: 0n,
  lifetime_payout: 0n,
  lifetime_net_profit: 0n,
};

const getPlayerRisk = async (user_id: string) => {
  const [state, profit_config] = await Promise.all([
    prisma.gamePlayerRiskState.findUnique({ where: { user_id } }),
    getGameHouseProfitConfig('default'),
  ]);
  const window_days = profit_config.give_back_window_days;
  const window_net = (await getPlayerWindowNet([user_id], window_days)).get(user_id) ?? 0n;
  const current = state ?? EMPTY_STATE;
  return {
    user_id,
    has_history: Boolean(state),
    cooling_remaining: current.cooling_remaining,
    win_streak: current.win_streak,
    jackpot_cooldown_remaining: current.jackpot_cooldown_remaining,
    lifetime_wagered: current.lifetime_wagered,
    lifetime_payout: current.lifetime_payout,
    lifetime_net_profit: current.lifetime_net_profit,
    window_days,
    window_net_profit: window_net,
    // Mirrors the profit engine's rules so admins can see why a player is treated a certain way.
    is_lifetime_profitable: current.lifetime_net_profit > 0n,
    is_net_loser: current.lifetime_net_profit < 0n || window_net < 0n,
    updated_at: state?.updated_at ?? null,
  };
};

const resetPlayerRisk = async (user_id: string, body: ResetBody, context: AdminAuditContext) => {
  if (!context.admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');
  const existing = await prisma.gamePlayerRiskState.findUnique({ where: { user_id } });
  if (!existing) throw new AppError(httpStatus.NOT_FOUND, 'Player has no risk history yet');

  const data: Prisma.GamePlayerRiskStateUpdateInput = {
    ...(body.reset_cooling ? { cooling_remaining: 0 } : {}),
    ...(body.reset_win_streak ? { win_streak: 0 } : {}),
    ...(body.reset_jackpot_lock ? { jackpot_cooldown_remaining: 0 } : {}),
    // Lifetime totals stay as history; only the net figure the engine reads is cleared.
    ...(body.reset_lifetime_net ? { lifetime_net_profit: 0n } : {}),
  };

  await prisma.$transaction(async (tx) => {
    const updated = await tx.gamePlayerRiskState.update({ where: { user_id }, data });
    await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
      action: 'player_risk.reset',
      entity_type: 'game_player_risk_state',
      entity_id: user_id,
      old_values: toJsonSafe({
        cooling_remaining: existing.cooling_remaining,
        win_streak: existing.win_streak,
        jackpot_cooldown_remaining: existing.jackpot_cooldown_remaining,
        lifetime_net_profit: existing.lifetime_net_profit,
      }) as unknown as Prisma.InputJsonObject,
      new_values: toJsonSafe({
        cooling_remaining: updated.cooling_remaining,
        win_streak: updated.win_streak,
        jackpot_cooldown_remaining: updated.jackpot_cooldown_remaining,
        lifetime_net_profit: updated.lifetime_net_profit,
        reason: body.reason,
      }) as unknown as Prisma.InputJsonObject,
    });
  });
  return getPlayerRisk(user_id);
};

// adminAuth + adminPasswordGate already run in GameAdminRoutes.
export const PlayerRiskAdminRoutes = express.Router();

PlayerRiskAdminRoutes.get(
  '/:user_id',
  requireAdminPermission('game.read'),
  validateRequest(playerRiskParamSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await getPlayerRisk(String(req.params.user_id));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Player risk state fetched', data });
  }),
);

PlayerRiskAdminRoutes.post(
  '/:user_id/reset',
  requireAdminPermission('game.runtime.control'),
  requireAdminIdempotency('game.player_risk.reset'),
  validateRequest(playerRiskResetSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await resetPlayerRisk(String(req.params.user_id), req.body as ResetBody, requestAuditContext(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Player risk state reset', data });
  }),
);

export default PlayerRiskAdminRoutes;
