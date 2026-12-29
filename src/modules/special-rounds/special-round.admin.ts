/**
 * Admin API for special rounds, mounted at /admin/games/special-rounds/:game_code
 * (game_code: greedy | greedy-classic), plus /global: one on/off switch for all games.
 */
import express, { type Request, type Response } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import AppError from '@/errors/app-error';
import validateRequest from '@/middlewares/validate-request';
import { requireAdminPermission } from '@/middlewares/admin-permission';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import { requestAuditContext } from '@/modules/admin/admin.request';
import catchAsync from '@/utils/catch-async';
import sendResponse from '@/utils/send-response';
import { SPECIAL_ROUND_GAME_CODES, isSpecialRoundGameCode, type SpecialRoundGameCode } from './special-round.definitions';
import {
  getSpecialGlobalSwitch,
  getSpecialRoundOverview,
  updateSpecialGlobalSwitch,
  previewSpecialSettings,
  specialSettingsHistory,
  triggerSpecialRound,
  updateSpecialSettings,
} from './special-round.service';

const params = z.object({ game_code: z.enum(SPECIAL_ROUND_GAME_CODES) });

const typeSetting = z
  .object({
    special_type: z.string().trim().min(1).max(32),
    expected_per_day: z.number().finite().min(0),
    option_codes: z.array(z.string().trim().min(1).max(64)).max(32),
  })
  .strict();

const settingsBody = z
  .object({
    types: z.array(typeSetting).min(1).max(2),
    /** Special rounds only when at most this many real players bet in the round. */
    max_real_players: z.number().int().min(0).optional(),
    /** Hard cap: at most this many specials (all types) per day. */
    max_specials_per_day: z.number().int().min(0).optional(),
  })
  .strict();

export const specialPreviewSchema = z.object({ params, body: settingsBody });
export const specialUpdateSchema = z.object({
  params,
  body: settingsBody.extend({ reason: z.string().trim().min(3).max(500) }).strict(),
});
export const specialTriggerSchema = z.object({
  params,
  body: z.object({ special_type: z.string().trim().min(1).max(32), reason: z.string().trim().min(3).max(500) }).strict(),
});
export const specialParamSchema = z.object({ params });
export const specialGlobalUpdateSchema = z.object({
  body: z.object({ enabled: z.boolean(), reason: z.string().trim().min(3).max(500) }).strict(),
});

const gameOf = (req: Request): SpecialRoundGameCode => {
  const value = String(req.params.game_code);
  if (!isSpecialRoundGameCode(value)) throw new AppError(httpStatus.NOT_FOUND, 'Round not found');
  return value;
};

const overview = catchAsync(async (req: Request, res: Response) => {
  const data = await getSpecialRoundOverview(gameOf(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Special rounds fetched', data });
});

const preview = catchAsync(async (req: Request, res: Response) => {
  const data = await previewSpecialSettings(gameOf(req), req.body.types, req.body.max_real_players, req.body.max_specials_per_day);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Special round preview', data });
});

const update = catchAsync(async (req: Request, res: Response) => {
  const data = await updateSpecialSettings(gameOf(req), req.body, requestAuditContext(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Special rounds updated', data });
});

const history = catchAsync(async (req: Request, res: Response) => {
  const data = await specialSettingsHistory(gameOf(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Special round history fetched', data });
});

const trigger = catchAsync(async (req: Request, res: Response) => {
  const data = await triggerSpecialRound(gameOf(req), req.body, requestAuditContext(req));
  sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Special round queued for the next round', data });
});

const globalSwitch = catchAsync(async (_req: Request, res: Response) => {
  const data = await getSpecialGlobalSwitch();
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Special round switch fetched', data });
});

const updateGlobalSwitch = catchAsync(async (req: Request, res: Response) => {
  const data = await updateSpecialGlobalSwitch(req.body, requestAuditContext(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: data.enabled ? 'Special rounds turned on' : 'Special rounds turned off', data });
});

const SpecialRoundAdminRoutes = express.Router();
// Central switch for all games (registered before /:game_code).
SpecialRoundAdminRoutes.get('/global', requireAdminPermission('game.read'), globalSwitch);
SpecialRoundAdminRoutes.put(
  '/global',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('special_round.global.update'),
  validateRequest(specialGlobalUpdateSchema),
  updateGlobalSwitch,
);
SpecialRoundAdminRoutes.get('/:game_code', requireAdminPermission('game.read'), validateRequest(specialParamSchema), overview);
SpecialRoundAdminRoutes.get('/:game_code/history', requireAdminPermission('game.read'), validateRequest(specialParamSchema), history);
SpecialRoundAdminRoutes.post('/:game_code/preview', requireAdminPermission('house_profit.manage'), validateRequest(specialPreviewSchema), preview);
SpecialRoundAdminRoutes.put(
  '/:game_code',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('special_round.config.update'),
  validateRequest(specialUpdateSchema),
  update,
);
SpecialRoundAdminRoutes.post(
  '/:game_code/trigger',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('special_round.manual_trigger'),
  validateRequest(specialTriggerSchema),
  trigger,
);

export default SpecialRoundAdminRoutes;
