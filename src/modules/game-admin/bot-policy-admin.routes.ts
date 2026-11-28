import express, { type Request, type Response } from 'express';
import httpStatus from 'http-status';
import { requireAdminPermission } from '@/middlewares/admin-permission';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import validateRequest from '@/middlewares/validate-request';
import catchAsync from '@/utils/catch-async';
import sendResponse from '@/utils/send-response';
import { requestAuditContext } from '@/modules/admin/admin.request';
import BotPolicyAdminService from './bot-policy-admin.services';
import { botPolicyParamSchema, botPolicyUpdateSchema, type BotPolicyUpdateBody } from './bot-policy-admin.validation';
import type { HouseProfitGameCode } from './house-profit.validation';

const gameCode = (req: Request) => req.params.game_code as HouseProfitGameCode;

// adminAuth + adminPasswordGate already run in GameAdminRoutes.
export const BotPolicyAdminRoutes = express.Router();

BotPolicyAdminRoutes.get(
  '/:game_code',
  requireAdminPermission('game.read'),
  validateRequest(botPolicyParamSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await BotPolicyAdminService.getEffectiveBotPolicy(gameCode(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Bot policy fetched', data });
  }),
);

BotPolicyAdminRoutes.get(
  '/:game_code/history',
  requireAdminPermission('game.read'),
  validateRequest(botPolicyParamSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await BotPolicyAdminService.history(gameCode(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Bot policy history fetched', data });
  }),
);

BotPolicyAdminRoutes.put(
  '/:game_code',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.bot_policy.update'),
  validateRequest(botPolicyUpdateSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await BotPolicyAdminService.update(gameCode(req), req.body as BotPolicyUpdateBody, requestAuditContext(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Bot policy updated', data });
  }),
);

export default BotPolicyAdminRoutes;
