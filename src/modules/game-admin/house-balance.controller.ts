import type { Request, Response } from 'express';
import httpStatus from 'http-status';
import catchAsync from '@/utils/catch-async';
import sendResponse from '@/utils/send-response';
import { requestAuditContext } from '@/modules/admin/admin.request';
import HouseBalanceService from './house-balance.services';
import type { HouseBalanceUpdateBody, PlayerSmallWinsToggleBody } from './house-balance.validation';

const getDashboard = catchAsync(async (_req: Request, res: Response) => {
  const data = await HouseBalanceService.dashboard();
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Balance system fetched', data });
});

const update = catchAsync(async (req: Request, res: Response) => {
  const data = await HouseBalanceService.update(req.body as HouseBalanceUpdateBody, requestAuditContext(req));
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Balance system updated', data });
});

const getHistory = catchAsync(async (_req: Request, res: Response) => {
  const data = await HouseBalanceService.history();
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Balance system history fetched', data });
});

const setPlayerSmallWinsOnly = catchAsync(async (req: Request, res: Response) => {
  const data = await HouseBalanceService.setPlayerSmallWinsOnly(
    String(req.params.user_id),
    req.body as PlayerSmallWinsToggleBody,
    requestAuditContext(req),
  );
  sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Player win mode updated', data });
});

export default { getDashboard, update, getHistory, setPlayerSmallWinsOnly };
