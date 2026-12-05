import httpStatus from 'http-status';
import { AdminApprovalStatus, Prisma } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { redisClient } from '@/infrastructure/redis/redis.client';
import {
  createPendingApproval,
  markApprovalApplied,
  verifyApprovalPayloadHash,
} from '@/modules/admin/admin-approval.services';
import { writeAdminAudit, type AdminAuditContext } from '@/modules/admin/admin.services';
import { isGameApprovalExempt } from '@/modules/admin/admin.permissions';
import {
  ALL_GAMES_CODE,
  DEFAULT_HOUSE_PROFIT_CONFIG,
  getDailyHouseStat,
  getRollingHouseStat,
  getTodayDateString,
  type DailyHouseFinancialSummary,
  type HouseProfitConfigData,
} from '@/modules/game-bot/profit-steering.service';
import { dateRangeEndingAt } from '@/utils/business-date';
import { steeringLastKey, steeringModesKey } from '@/modules/game-bot/steering-telemetry';
import {
  HOUSE_PROFIT_PLAYABLE_GAMES,
  houseProfitConfigSchema,
  type HouseProfitConfigInput,
  type HouseProfitGameCode,
  type HouseProfitUpdateBody,
} from './house-profit.validation';

export const HOUSE_PROFIT_UPDATE_ACTION = 'house_profit.update';
const AUDIT_ENTITY = 'house_profit_config';

/** Where a game's effective config comes from. */
export type HouseProfitConfigSource = 'game' | 'default' | 'built_in';

type EditableKey = keyof HouseProfitConfigInput;
const EDITABLE_KEYS: EditableKey[] = [
  'target_house_profit_pct',
  'target_player_rtp_pct',
  'max_daily_loss_coins',
  'give_back_lost_pct',
  'give_back_window_days',
  'big_wins_mode',
  'weekly_guarantee_enabled',
  'min_weekly_profit_pct',
  'anti_profit_exit_enabled',
  'round_payout_cap_pct_of_daily_loss',
  'weekly_recovery_payout_cap_pct',
  'weekly_min_wagered_coins',
  'rtp_floor_pct',
  'rtp_ceiling_pct',
  'give_back_rtp_ceiling_pct',
  'outcome_mode',
];

const pickEditable = (config: HouseProfitConfigData | HouseProfitConfigInput): HouseProfitConfigInput =>
  Object.fromEntries(EDITABLE_KEYS.map((key) => [key, config[key]])) as HouseProfitConfigInput;

/** JSON form (bigints as strings) used in approvals, audit logs and responses. */
const toJsonConfig = (config: HouseProfitConfigInput): Prisma.InputJsonObject =>
  Object.fromEntries(
    EDITABLE_KEYS.map((key) => {
      const value = config[key];
      return [key, typeof value === 'bigint' ? value.toString() : value];
    }),
  ) as Prisma.InputJsonObject;

/** Approvals and history saved before fair mode existed have no outcome_mode: they were steered. */
const withLegacyMode = (config: object | null): object => ({ outcome_mode: 'steered', ...(config ?? {}) });

const rowToConfig = (row: Record<string, unknown>): HouseProfitConfigInput =>
  pickEditable(row as unknown as HouseProfitConfigData);

/** Load the config a game actually runs with, and where it comes from. */
export const getEffectiveConfig = async (
  game_code: HouseProfitGameCode,
): Promise<{
  game_code: HouseProfitGameCode;
  source: HouseProfitConfigSource;
  inherited: boolean;
  updated_at: Date | null;
  config: HouseProfitConfigInput;
}> => {
  const rows = await prisma.gameHouseProfitConfig.findMany({
    where: { game_code: { in: [game_code, 'default'] } },
  });
  const own = rows.find((row) => row.game_code === game_code);
  const shared = rows.find((row) => row.game_code === 'default');
  const row = own ?? shared;
  const source: HouseProfitConfigSource = own
    ? game_code === 'default'
      ? 'default'
      : 'game'
    : shared
      ? 'default'
      : 'built_in';
  return {
    game_code,
    source,
    inherited: game_code !== 'default' && !own,
    updated_at: own?.updated_at ?? null,
    config: row ? rowToConfig(row) : pickEditable(DEFAULT_HOUSE_PROFIT_CONFIG),
  };
};

type ApprovalPayload = {
  game_code: HouseProfitGameCode;
  reset_to_default: boolean;
  config: Prisma.JsonObject | null;
  previous: Prisma.JsonObject;
  previous_updated_at: string | null;
  reason: string;
  restored_from_audit_id?: string;
};

const requireAdmin = (context: AdminAuditContext) => {
  if (!context.admin_user_id || !context.idempotency_key) {
    throw new AppError(httpStatus.UNAUTHORIZED, 'Authenticated admin and Idempotency-Key are required');
  }
  return { admin_user_id: context.admin_user_id, idempotency_key: context.idempotency_key };
};

const submitForApproval = async (
  game_code: HouseProfitGameCode,
  input: { config?: Partial<HouseProfitConfigInput>; reset_to_default?: boolean; reason: string; restored_from_audit_id?: string },
  context: AdminAuditContext,
) => {
  const { admin_user_id, idempotency_key } = requireAdmin(context);
  if (input.reset_to_default && game_code === 'default') {
    throw new AppError(httpStatus.BAD_REQUEST, 'The default config cannot be reset to itself');
  }

  const current = await getEffectiveConfig(game_code);
  let next: HouseProfitConfigInput | null = null;
  if (!input.reset_to_default) {
    // Validates ranges and cross-field rules on the full merged config;
    // a ZodError here becomes a field-level validation error response.
    next = houseProfitConfigSchema.parse({ ...current.config, ...(input.config ?? {}) });
  }

  const payload: ApprovalPayload = {
    game_code,
    reset_to_default: Boolean(input.reset_to_default),
    config: next ? (toJsonConfig(next) as Prisma.JsonObject) : null,
    previous: toJsonConfig(current.config) as Prisma.JsonObject,
    previous_updated_at: current.updated_at?.toISOString() ?? null,
    reason: input.reason,
    ...(input.restored_from_audit_id ? { restored_from_audit_id: input.restored_from_audit_id } : {}),
  };

  // Super admins and game operators: the change takes effect immediately (still audit-logged).
  if (isGameApprovalExempt(context.actor_role)) {
    await prisma.$transaction((tx) => writeHouseProfitChange(tx, payload, context));
    return { status: 'applied' as const, ...(await getEffectiveConfig(game_code)) };
  }

  return prisma.$transaction(async (tx) => {
    const approval = await createPendingApproval(
      {
        admin_user_id,
        action_type: HOUSE_PROFIT_UPDATE_ACTION,
        target_type: AUDIT_ENTITY,
        target_id: game_code,
        payload: payload as unknown as Prisma.InputJsonValue,
        idempotency_key,
      },
      tx,
    );
    await writeAdminAudit(
      tx,
      { ...context, approval_request_id: approval.id, outcome: 'success' },
      {
        action: 'house_profit.config.update_requested',
        entity_type: AUDIT_ENTITY,
        entity_id: game_code,
        old_values: payload.previous,
        new_values: (payload.config ?? { reset_to_default: true }) as Prisma.InputJsonValue,
      },
    );
    return {
      status: 'pending_approval' as const,
      approval_id: approval.id,
      game_code,
      expires_at: approval.expires_at,
    };
  });
};

const requestUpdate = (game_code: HouseProfitGameCode, body: HouseProfitUpdateBody, context: AdminAuditContext) =>
  submitForApproval(game_code, body, context);

/** Write a validated change and record it in the audit log (shared by approved and direct changes). */
const writeHouseProfitChange = async (
  tx: Prisma.TransactionClient,
  payload: ApprovalPayload,
  context: AdminAuditContext,
  approval_id?: string,
) => {
  const row = await tx.gameHouseProfitConfig.findUnique({ where: { game_code: payload.game_code } });
  const row_updated_at = row?.updated_at?.toISOString() ?? null;
  if (row_updated_at !== payload.previous_updated_at) {
    throw new AppError(httpStatus.CONFLICT, 'House profit config changed after this request was made; submit a new request');
  }

  let new_values: Prisma.InputJsonValue;
  if (payload.reset_to_default) {
    if (row) await tx.gameHouseProfitConfig.delete({ where: { game_code: payload.game_code } });
    new_values = { reset_to_default: true };
  } else {
    const next = houseProfitConfigSchema.parse(withLegacyMode(payload.config));
    await tx.gameHouseProfitConfig.upsert({
      where: { game_code: payload.game_code },
      create: { game_code: payload.game_code, ...next },
      update: next,
    });
    new_values = toJsonConfig(next);
  }

  if (approval_id) await markApprovalApplied(tx, approval_id, context);
  await writeAdminAudit(
    tx,
    { ...context, ...(approval_id ? { approval_request_id: approval_id } : {}), outcome: 'success' },
    {
      action: 'house_profit.config.updated',
      entity_type: AUDIT_ENTITY,
      entity_id: payload.game_code,
      old_values: { ...payload.previous, inherited: !row && payload.game_code !== 'default' },
      new_values: approval_id ? new_values : { ...(new_values as Prisma.JsonObject), approval: 'not_required_super_admin', reason: payload.reason },
    },
  );
};

const applyApproved = async (approval_id: string, context: AdminAuditContext) => {
  const admin_user_id = context.admin_user_id;
  if (!admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');

  return prisma.$transaction(async (tx) => {
    const approval = await tx.adminApprovalRequest.findUnique({ where: { id: approval_id } });
    if (!approval || approval.action_type !== HOUSE_PROFIT_UPDATE_ACTION) {
      throw new AppError(httpStatus.NOT_FOUND, 'House profit approval not found');
    }
    if (approval.requested_by_admin_id !== admin_user_id) {
      throw new AppError(httpStatus.FORBIDDEN, 'Only the requesting admin can apply this approval');
    }
    if (approval.status !== AdminApprovalStatus.approved || approval.expires_at <= new Date()) {
      throw new AppError(httpStatus.CONFLICT, 'House profit approval is not ready');
    }
    verifyApprovalPayloadHash(approval.payload, approval.payload_hash);
    const payload = approval.payload as unknown as ApprovalPayload;

    await writeHouseProfitChange(tx, payload, context, approval.id);
    return { game_code: payload.game_code, applied: true };
  }).then(async (result) => ({ ...result, ...(await getEffectiveConfig(result.game_code)) }));
};

const history = async (game_code: HouseProfitGameCode, limit = 50) =>
  prisma.auditLog.findMany({
    where: {
      entity_type: AUDIT_ENTITY,
      entity_id: game_code,
      action: { in: ['house_profit.config.updated', 'house_profit.config.update_requested'] },
    },
    orderBy: { created_at: 'desc' },
    take: Math.min(Math.max(limit, 1), 200),
    select: {
      id: true,
      action: true,
      actor_role: true,
      approval_request_id: true,
      old_values: true,
      new_values: true,
      created_at: true,
      admin_user: { select: { id: true, email: true, display_name: true } },
    },
  });

/** Ask (via approval) to put back the settings that were live before an applied change. */
const requestRestore = async (
  game_code: HouseProfitGameCode,
  body: { audit_log_id: string; reason: string },
  context: AdminAuditContext,
) => {
  const entry = await prisma.auditLog.findFirst({
    where: { id: body.audit_log_id, entity_type: AUDIT_ENTITY, entity_id: game_code, action: 'house_profit.config.updated' },
  });
  if (!entry || !entry.old_values || typeof entry.old_values !== 'object') {
    throw new AppError(httpStatus.NOT_FOUND, 'House profit history entry not found');
  }
  const old_values = entry.old_values as Record<string, unknown>;
  if (old_values.inherited === true) {
    return submitForApproval(game_code, { reset_to_default: true, reason: body.reason, restored_from_audit_id: entry.id }, context);
  }
  const { inherited: _ignored, ...config } = old_values;
  return submitForApproval(
    game_code,
    { config: houseProfitConfigSchema.parse(withLegacyMode(config)), reason: body.reason, restored_from_audit_id: entry.id },
    context,
  );
};

const periodDays = { daily: 1, weekly: 7, monthly: 30 } as const;
type Period = keyof typeof periodDays;

const statForPeriod = (game_code: string, period: Period, today: string): Promise<DailyHouseFinancialSummary> =>
  period === 'daily' ? getDailyHouseStat(game_code, today) : getRollingHouseStat(game_code, periodDays[period], today);

const paidBackPct = (stat: DailyHouseFinancialSummary): number =>
  stat.total_wagered > 0n ? (Number(stat.total_paid_out) / Number(stat.total_wagered)) * 100 : 0;

const overview = async (period: Period) => {
  const today = getTodayDateString();
  const now = new Date();
  const [summary, plans] = await Promise.all([
    statForPeriod(ALL_GAMES_CODE, period, today),
    prisma.houseOutcomePlan.findMany({
      where: { status: 'active', starts_at: { lte: now }, OR: [{ ends_at: null }, { ends_at: { gt: now } }] },
      select: { game_code: true, direction: true, target_bps: true },
    }),
  ]);

  const games = await Promise.all(
    HOUSE_PROFIT_PLAYABLE_GAMES.map(async (game_code) => {
      const [stat, effective] = await Promise.all([
        statForPeriod(game_code, period, today),
        getEffectiveConfig(game_code),
      ]);
      const plan = plans.find((item) => item.game_code === game_code);
      // A planned loss is negative, and is never reported as a missed target.
      const target = plan
        ? (plan.direction === 'loss' ? -plan.target_bps : plan.target_bps) / 100
        : effective.config.target_house_profit_pct;
      const status: 'no_bets' | 'plan_running' | 'meeting_target' | 'below_target' | 'losing' =
        plan
          ? 'plan_running'
          : stat.total_bets === 0
          ? 'no_bets'
          : stat.house_profit < 0n
            ? 'losing'
            : stat.house_kept_pct >= target
              ? 'meeting_target'
              : 'below_target';
      return {
        game_code,
        players: stat.total_players,
        bets: stat.total_bets,
        wagered: stat.total_wagered,
        paid_out: stat.total_paid_out,
        paid_back_pct: Number(paidBackPct(stat).toFixed(1)),
        house_kept_pct: Number(stat.house_kept_pct.toFixed(1)),
        house_profit: stat.house_profit,
        target_pct: target,
        config_source: effective.source,
        status,
      };
    }),
  );

  const chart_dates = dateRangeEndingAt(today, period === 'monthly' ? 30 : 14);
  const grouped = await prisma.dailyGameHouseStat.groupBy({
    by: ['stat_date'],
    where: { stat_date: { in: chart_dates }, game_code: { not: ALL_GAMES_CODE } },
    _sum: { total_wagered: true, total_paid_out: true, total_bets: true, total_players: true },
  });
  const by_date = new Map(grouped.map((row) => [row.stat_date, row._sum]));
  const daily_chart = chart_dates.map((date) => {
    const row = by_date.get(date);
    const wagered = row?.total_wagered ?? 0n;
    const paid_out = row?.total_paid_out ?? 0n;
    const profit = wagered - paid_out;
    return {
      date,
      wagered,
      paid_out,
      house_profit: profit,
      house_kept_pct: Number((wagered > 0n ? (Number(profit) / Number(wagered)) * 100 : 0).toFixed(1)),
      bets: row?.total_bets ?? 0,
      players: row?.total_players ?? 0,
      is_profit: profit >= 0n,
    };
  });

  const count = (status: string) => games.filter((game) => game.status === status).length;
  return {
    period,
    business_date: today,
    summary: {
      house_profit: summary.house_profit,
      house_kept_pct: Number(summary.house_kept_pct.toFixed(1)),
      total_wagered: summary.total_wagered,
      total_paid_out: summary.total_paid_out,
      paid_back_pct: Number(paidBackPct(summary).toFixed(1)),
      total_players: summary.total_players,
      total_bets: summary.total_bets,
      target_status: {
        meeting_target: count('meeting_target'),
        below_target: count('below_target'),
        losing: count('losing'),
        no_bets: count('no_bets'),
        plan_running: count('plan_running'),
      },
    },
    games,
    daily_chart,
  };
};

/** Latest profit-engine decision per game and how often each mode ran today. */
const live = async () => {
  const today = getTodayDateString();
  const redis_ready = redisClient.isReady;
  const games = await Promise.all(
    HOUSE_PROFIT_PLAYABLE_GAMES.map(async (game_code) => {
      if (!redis_ready) return { game_code, last: null, modes_today: {} };
      const [last, modes] = await Promise.all([
        redisClient.hGetAll(steeringLastKey(game_code)),
        redisClient.hGetAll(steeringModesKey(game_code, today)),
      ]);
      return {
        game_code,
        last: last && Object.keys(last).length
          ? {
              mode: last.mode ?? null,
              reason: last.reason ?? null,
              target_human_win_rate: last.target_human_win_rate ? Number(last.target_human_win_rate) : null,
              max_allowed_human_payout: last.max_allowed_human_payout ?? null,
              decided_at: last.decided_at ?? null,
            }
          : null,
        modes_today: Object.fromEntries(Object.entries(modes ?? {}).map(([mode, value]) => [mode, Number(value)])),
      };
    }),
  );
  return { business_date: today, live_available: redis_ready, games };
};

export default { getEffectiveConfig, requestUpdate, applyApproved, history, requestRestore, overview, live };
