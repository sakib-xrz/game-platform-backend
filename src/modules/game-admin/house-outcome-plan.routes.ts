import express, { type Request, type Response } from 'express';
import httpStatus from 'http-status';
import { requireAdminPermission } from '@/middlewares/admin-permission';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import validateRequest from '@/middlewares/validate-request';
import { requestAuditContext } from '@/modules/admin/admin.request';
import catchAsync from '@/utils/catch-async';
import { toJsonSafe } from '@/utils/json-safe';
import sendResponse from '@/utils/send-response';
import HouseOutcomePlanService from './house-outcome-plan.services';
import { planPreviewSchema, planStartSchema, planStopAllSchema, planStopSchema } from './house-outcome-plan.validation';

const send = (res: Response, message: string, data: unknown) =>
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message, data: toJsonSafe(data) });

// adminAuth + adminPasswordGate already run in GameAdminRoutes.
export const HouseOutcomePlanRoutes = express.Router();

HouseOutcomePlanRoutes.get(
  '/',
  requireAdminPermission('game.read'),
  catchAsync(async (_req: Request, res: Response) => send(res, 'Profit/loss plans', await HouseOutcomePlanService.list())),
);
// Saves nothing, so it needs no idempotency key.
HouseOutcomePlanRoutes.post(
  '/preview',
  requireAdminPermission('house_profit.manage'),
  validateRequest(planPreviewSchema),
  catchAsync(async (req: Request, res: Response) => send(res, 'Profit/loss plan checked', await HouseOutcomePlanService.preview(req.body))),
);
HouseOutcomePlanRoutes.post(
  '/start',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_outcome_plan.start'),
  validateRequest(planStartSchema),
  catchAsync(async (req: Request, res: Response) =>
    send(res, 'Profit/loss plan started', await HouseOutcomePlanService.start(req.body, requestAuditContext(req)))),
);
HouseOutcomePlanRoutes.post(
  '/stop-all',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_outcome_plan.stop_all'),
  validateRequest(planStopAllSchema),
  catchAsync(async (req: Request, res: Response) =>
    send(res, 'Profit/loss plans stopped', await HouseOutcomePlanService.stopPlans(null, req.body.reason, requestAuditContext(req)))),
);
HouseOutcomePlanRoutes.post(
  '/:id/stop',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_outcome_plan.stop'),
  validateRequest(planStopSchema),
  catchAsync(async (req: Request, res: Response) =>
    send(res, 'Profit/loss plan stopped', await HouseOutcomePlanService.stopPlans(String(req.params.id), req.body.reason, requestAuditContext(req)))),
);

export default HouseOutcomePlanRoutes;
