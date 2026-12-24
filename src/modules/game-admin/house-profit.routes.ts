import express from 'express';
import { requireAdminPermission } from '@/middlewares/admin-permission';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import validateRequest from '@/middlewares/validate-request';
import HouseOutcomePlanRoutes from './house-outcome-plan.routes';
import HouseBalanceController from './house-balance.controller';
import { houseBalanceUpdateSchema, playerSmallWinsToggleSchema } from './house-balance.validation';
import HouseProfitAdminController from './house-profit.controller';
import {
  houseProfitApplySchema,
  houseProfitConfigParamSchema,
  houseProfitOverviewSchema,
  houseProfitRestoreSchema,
  houseProfitUpdateSchema,
} from './house-profit.validation';

// adminAuth + adminPasswordGate already run in GameAdminRoutes.
export const HouseProfitAdminRoutes = express.Router();

HouseProfitAdminRoutes.use('/plans', HouseOutcomePlanRoutes);
HouseProfitAdminRoutes.get('/balance', requireAdminPermission('game.read'), HouseBalanceController.getDashboard);
HouseProfitAdminRoutes.get('/balance/history', requireAdminPermission('game.read'), HouseBalanceController.getHistory);
HouseProfitAdminRoutes.put(
  '/balance',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_balance.update'),
  validateRequest(houseBalanceUpdateSchema),
  HouseBalanceController.update,
);
HouseProfitAdminRoutes.put(
  '/balance/players/:user_id/small-wins',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_balance.player_small_wins'),
  validateRequest(playerSmallWinsToggleSchema),
  HouseBalanceController.setPlayerSmallWinsOnly,
);
HouseProfitAdminRoutes.get('/overview', requireAdminPermission('game.read'), validateRequest(houseProfitOverviewSchema), HouseProfitAdminController.getOverview);
HouseProfitAdminRoutes.get('/live', requireAdminPermission('game.read'), HouseProfitAdminController.getLive);

// Must be registered before '/config/:game_code' routes.
HouseProfitAdminRoutes.post(
  '/config/apply-approved',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_profit.apply'),
  validateRequest(houseProfitApplySchema),
  HouseProfitAdminController.applyApproved,
);

HouseProfitAdminRoutes.get('/config/:game_code', requireAdminPermission('game.read'), validateRequest(houseProfitConfigParamSchema), HouseProfitAdminController.getConfig);
HouseProfitAdminRoutes.get('/config/:game_code/history', requireAdminPermission('game.read'), validateRequest(houseProfitConfigParamSchema), HouseProfitAdminController.getHistory);

// Changes always go through a second admin's approval.
HouseProfitAdminRoutes.put(
  '/config/:game_code',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_profit.update'),
  validateRequest(houseProfitUpdateSchema),
  HouseProfitAdminController.updateConfig,
);
HouseProfitAdminRoutes.post(
  '/config/:game_code/restore',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('game.house_profit.restore'),
  validateRequest(houseProfitRestoreSchema),
  HouseProfitAdminController.restore,
);

export default HouseProfitAdminRoutes;
