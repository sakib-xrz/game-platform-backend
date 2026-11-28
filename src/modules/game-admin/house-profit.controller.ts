import type { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '@/utils/catch-async';
import sendResponse from '@/utils/send-response';
import { requestAuditContext } from '@/modules/admin/admin.request';
import HouseProfitService from './house-profit.services';
import type { HouseProfitGameCode, HouseProfitUpdateBody } from './house-profit.validation';

const gameCode = (req: Request) => req.params.game_code as HouseProfitGameCode;

const getOverview = catchAsync(async (req: Request, res: Response) => {
  const period = (req.query.period as 'daily' | 'weekly' | 'monthly') ?? 'daily';
  const data = await HouseProfitService.overview(period);
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'House profit overview fetched', data });
});

const getLive = catchAsync(async (_req: Request, res: Response) => {
  const data = await HouseProfitService.live();
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'House profit live status fetched', data });
});

const getConfig = catchAsync(async (req: Request, res: Response) => {
  const data = await HouseProfitService.getEffectiveConfig(gameCode(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'House profit config fetched', data });
});

const updateConfig = catchAsync(async (req: Request, res: Response) => {
  const data = await HouseProfitService.requestUpdate(gameCode(req), req.body as HouseProfitUpdateBody, requestAuditContext(req));
  sendResponse(res, { statusCode: data.status === 'applied' ? httpStatus.OK : httpStatus.ACCEPTED, success: true, message: data.status === 'applied' ? 'House profit change applied' : 'House profit change is pending approval', data });
});

const applyApproved = catchAsync(async (req: Request, res: Response) => {
  const data = await HouseProfitService.applyApproved(String(req.body.approval_id), requestAuditContext(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'House profit change applied', data });
});

const getHistory = catchAsync(async (req: Request, res: Response) => {
  const data = await HouseProfitService.history(gameCode(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'House profit history fetched', data });
});

const restore = catchAsync(async (req: Request, res: Response) => {
  const data = await HouseProfitService.requestRestore(gameCode(req), req.body, requestAuditContext(req));
  sendResponse(res, { statusCode: data.status === 'applied' ? httpStatus.OK : httpStatus.ACCEPTED, success: true, message: data.status === 'applied' ? 'House profit change applied' : 'House profit restore is pending approval', data });
});

export default { getOverview, getLive, getConfig, updateConfig, applyApproved, getHistory, restore };
