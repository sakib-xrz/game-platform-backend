import express, { type Request, type Response } from 'express';
import httpStatus from 'http-status';
import { z } from 'zod';
import { AuditActorType, Prisma } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { requireAdminPermission } from '@/middlewares/admin-permission';
import { requireAdminIdempotency } from '@/middlewares/admin-idempotency';
import validateRequest from '@/middlewares/validate-request';
import { requestAuditContext } from '@/modules/admin/admin.request';
import type { AdminAuditContext } from '@/modules/admin/admin.services';
import { WIN_TARGET_GAMES, WIN_TARGET_STATUS } from '@/modules/game-bot/player-win-target';
import catchAsync from '@/utils/catch-async';
import sendResponse from '@/utils/send-response';

/** Admin API for "let this player win back N coins" targets. */

type TargetRow = {
  id: string;
  user_id: string;
  game_code: string;
  target_coins: bigint;
  won_coins: bigint;
  win_chance_pct: number;
  status: string;
  reason: string;
  rounds_played: number;
  rounds_won: number;
  created_at: Date;
  ended_at: Date | null;
  display_name: string | null;
  external_user_id: string | null;
  app_name: string | null;
  created_by: string | null;
};

const present = (row: TargetRow) => ({
  ...row,
  target_coins: row.target_coins.toString(),
  won_coins: row.won_coins.toString(),
  remaining: (row.target_coins - row.won_coins > 0n ? row.target_coins - row.won_coins : 0n).toString(),
});

const selectTargets = (where: Prisma.Sql, limit: number) => prisma.$queryRaw<TargetRow[]>`
  SELECT t.id, t.user_id, t.game_code, t.target_coins, t.won_coins, t.win_chance_pct, t.status, t.reason,
         t.rounds_played, t.rounds_won, t.created_at, t.ended_at,
         pu.display_name, pu.external_user_id, pa.app_name, au.display_name AS created_by
  FROM player_win_targets t
  LEFT JOIN platform_users pu ON pu.id = t.user_id
  LEFT JOIN platform_apps pa ON pa.id = pu.platform_app_id
  LEFT JOIN admin_users au ON au.id = t.created_by_admin_id
  WHERE ${where}
  ORDER BY (t.status = 'active') DESC, t.created_at DESC
  LIMIT ${limit}`;

const list = async (status: 'active' | 'all') =>
  (await selectTargets(status === 'active' ? Prisma.sql`t.status = 'active'` : Prisma.sql`TRUE`, 100)).map(present);

const forUser = async (user_id: string) => (await selectTargets(Prisma.sql`t.user_id = ${user_id}`, 10)).map(present);

const audit = (tx: Prisma.TransactionClient, context: AdminAuditContext, action: string, entity_id: string, values: Prisma.JsonObject) =>
  tx.auditLog.create({
    data: {
      actor_type: AuditActorType.admin,
      actor_id: context.admin_user_id,
      admin_user_id: context.admin_user_id,
      actor_role: context.actor_role,
      request_id: context.request_id,
      ip_address: context.ip_address,
      user_agent: context.user_agent,
      outcome: 'success',
      action,
      entity_type: 'player_win_target',
      entity_id,
      new_values: values,
    },
  });

const create = async (
  input: { user_id: string; target_coins: string; game_code: string; win_chance_pct: number; reason: string },
  context: AdminAuditContext,
) => {
  const user_id = input.user_id.trim();
  const [player, bot] = await Promise.all([
    prisma.platformUser.findUnique({ where: { id: user_id }, select: { id: true } }),
    prisma.gameBot.findUnique({ where: { id: user_id }, select: { id: true } }),
  ]);
  const wallet = player ? null : await prisma.wallet.findFirst({ where: { user_id }, select: { id: true } });
  if (bot || (!player && !wallet)) throw new AppError(httpStatus.NOT_FOUND, 'User not found');

  try {
    return await prisma.$transaction(async (tx) => {
      const created = await tx.playerWinTarget.create({
        data: {
          user_id,
          game_code: input.game_code,
          target_coins: BigInt(input.target_coins),
          win_chance_pct: input.win_chance_pct,
          reason: input.reason.trim(),
          created_by_admin_id: context.admin_user_id ?? null,
        },
      });
      await audit(tx, context, 'player.win_target.created', created.id, {
        user_id,
        target_coins: input.target_coins,
        game_code: input.game_code,
        win_chance_pct: input.win_chance_pct,
        reason: input.reason.trim(),
      });
      return created.id;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new AppError(httpStatus.CONFLICT, 'This player already has a running win target');
    }
    throw error;
  }
};

const cancel = async (id: string, context: AdminAuditContext) =>
  prisma.$transaction(async (tx) => {
    const updated = await tx.playerWinTarget.updateMany({
      where: { id, status: WIN_TARGET_STATUS.active },
      data: { status: WIN_TARGET_STATUS.cancelled, ended_at: new Date(), ended_by_admin_id: context.admin_user_id ?? null },
    });
    if (!updated.count) throw new AppError(httpStatus.NOT_FOUND, 'Win target not found or already ended');
    await audit(tx, context, 'player.win_target.cancelled', id, {});
  });

const createSchema = z.object({
  body: z.object({
    user_id: z.string().trim().min(1).max(128),
    target_coins: z.string().regex(/^[1-9]\d{0,14}$/, 'target_coins must be a positive whole number'),
    game_code: z.enum(WIN_TARGET_GAMES).default('all'),
    win_chance_pct: z.coerce.number().int().min(10).max(100).default(70),
    reason: z.string().trim().min(3).max(250),
  }),
});
const listSchema = z.object({ query: z.object({ status: z.enum(['active', 'all']).default('active') }) });
const userSchema = z.object({ params: z.object({ user_id: z.string().trim().min(1).max(128) }) });
const idSchema = z.object({ params: z.object({ id: z.string().trim().min(1).max(64) }) });

const toJson = (value: unknown) => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));

// adminAuth + adminPasswordGate already run in GameAdminRoutes.
export const PlayerWinTargetRoutes = express.Router();
PlayerWinTargetRoutes.get(
  '/list',
  requireAdminPermission('game.read'),
  validateRequest(listSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await list((req.query.status as 'active' | 'all') ?? 'active');
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Win targets', data: toJson(data) });
  }),
);
PlayerWinTargetRoutes.get(
  '/user/:user_id',
  requireAdminPermission('game.read'),
  validateRequest(userSchema),
  catchAsync(async (req: Request, res: Response) => {
    const data = await forUser(String(req.params.user_id));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Player win targets', data: toJson(data) });
  }),
);
PlayerWinTargetRoutes.post(
  '/create',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('player.win_target.create'),
  validateRequest(createSchema),
  catchAsync(async (req: Request, res: Response) => {
    const id = await create(req.body, requestAuditContext(req));
    sendResponse(res, { statusCode: httpStatus.CREATED, success: true, message: 'Win target started', data: { id } });
  }),
);
PlayerWinTargetRoutes.post(
  '/:id/cancel',
  requireAdminPermission('house_profit.manage'),
  requireAdminIdempotency('player.win_target.cancel'),
  validateRequest(idSchema),
  catchAsync(async (req: Request, res: Response) => {
    await cancel(String(req.params.id), requestAuditContext(req));
    sendResponse(res, { statusCode: httpStatus.OK, success: true, message: 'Win target stopped', data: { id: req.params.id } });
  }),
);

export default PlayerWinTargetRoutes;
