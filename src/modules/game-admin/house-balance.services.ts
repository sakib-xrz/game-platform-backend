import httpStatus from 'http-status';
import { Prisma } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { redisClient } from '@/infrastructure/redis/redis.client';
import { isGameApprovalExempt } from '@/modules/admin/admin.permissions';
import { writeAdminAudit, type AdminAuditContext } from '@/modules/admin/admin.services';
import {
  DEFAULT_HOUSE_BALANCE_CONFIG,
  balanceRtpPct,
  globalLossRoom,
  worstCaseSingleWin,
  type HouseBalanceConfig,
} from '@/modules/game-bot/house-balance';
import {
  HOUSE_BALANCE_ID,
  clearHouseBalanceCache,
  dailyPacingFor,
  loadMonthFigures,
  pacingFor,
  rowToBalanceConfig,
} from '@/modules/game-bot/house-balance.service';
import {
  ALL_GAMES_CODE,
  BIG_WINS_MULTIPLIER,
  roundPayoutCap,
  loadGameHouseProfitConfig,
} from '@/modules/game-bot/profit-steering.service';
import { steeringLastKey } from '@/modules/game-bot/steering-telemetry';
import { dateRangeEndingAt, shiftDateString } from '@/utils/business-date';
import { loadLivePayouts } from './house-outcome-plan.services';
import { HOUSE_PROFIT_PLAYABLE_GAMES } from './house-profit.validation';
import {
  houseBalanceConfigSchema,
  type HouseBalanceInput,
  type HouseBalanceUpdateBody,
  type PlayerSmallWinsToggleBody,
} from './house-balance.validation';
import { evaluateUserRoundWinRule } from '@/modules/game-bot/user-profit-cap';

const AUDIT_ENTITY = 'house_balance_config';

const toJson = (config: HouseBalanceConfig): Prisma.InputJsonObject => ({
  enabled: config.enabled,
  pacing_mode: config.pacing_mode,
  target_margin_pct: config.target_margin_pct,
  use_round_cap: config.use_round_cap,
  monthly_profit_target_coins: config.monthly_profit_target_coins.toString(),
  monthly_target_day: config.monthly_target_day,
  max_user_monthly_profit_coins: config.max_user_monthly_profit_coins.toString(),
  rtp_min_pct: config.rtp_min_pct,
  rtp_max_pct: config.rtp_max_pct,
  rtp_override_pct: config.rtp_override_pct,
  global_daily_loss_limit_coins: config.global_daily_loss_limit_coins.toString(),
  month_floor_coins: config.month_floor_coins.toString(),
  win_style: config.win_style,
});

const loadRow = (db: Prisma.TransactionClient | typeof prisma = prisma) =>
  db.houseBalanceConfig.findUnique({ where: { id: HOUSE_BALANCE_ID } });

export const getBalanceConfig = async () => {
  const row = await loadRow();
  return { config: rowToBalanceConfig(row), updated_at: row?.updated_at ?? null, updated_by: row?.updated_by ?? null };
};

/**
 * Change the balance settings. Only super admins and game operators may do
 * this (no second-admin approval flow); every change is audit-logged.
 */
const update = async (body: HouseBalanceUpdateBody, context: AdminAuditContext) => {
  if (!context.admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');
  if (!isGameApprovalExempt(context.actor_role)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only a game admin can change the balance system');
  }
  await prisma.$transaction(async (tx) => {
    const row = await loadRow(tx);
    const previous = rowToBalanceConfig(row);
    const next = houseBalanceConfigSchema.parse({ ...previous, ...body.config }) as HouseBalanceInput;
    const data = { ...next, updated_by: context.admin_user_id };
    await tx.houseBalanceConfig.upsert({ where: { id: HOUSE_BALANCE_ID }, create: { id: HOUSE_BALANCE_ID, ...data }, update: data });
    await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
      action: 'house_balance.config.updated',
      entity_type: AUDIT_ENTITY,
      entity_id: HOUSE_BALANCE_ID,
      old_values: toJson(previous),
      new_values: { ...toJson(next), reason: body.reason },
    });
  });
  clearHouseBalanceCache();
  return getBalanceConfig();
};

const history = (limit = 30) =>
  prisma.auditLog.findMany({
    where: { entity_type: AUDIT_ENTITY, entity_id: HOUSE_BALANCE_ID },
    orderBy: { created_at: 'desc' },
    take: Math.min(Math.max(limit, 1), 100),
    select: {
      id: true,
      action: true,
      old_values: true,
      new_values: true,
      created_at: true,
      admin_user: { select: { id: true, email: true, display_name: true } },
    },
  });

/** Biggest win one player can take in one round, per game, and the round cap that also applies. */
const gameLimits = () =>
  Promise.all(
    HOUSE_PROFIT_PLAYABLE_GAMES.map(async (game_code) => {
      const [rows, config] = await Promise.all([loadLivePayouts(game_code), loadGameHouseProfitConfig(game_code)]);
      const worst = worstCaseSingleWin(rows);
      const big_wins = BIG_WINS_MULTIPLIER[config.big_wins_mode] ?? BIG_WINS_MULTIPLIER.balanced;
      const round_cap = (roundPayoutCap(config) * big_wins.numerator) / big_wins.denominator;
      const max_round_bet = rows.reduce((max, row) => (row.max_round_bet > max ? row.max_round_bet : max), 0n);
      return {
        game_code,
        max_round_bet,
        worst_single_win: worst.payout,
        worst_single_net_win: worst.net_win,
        round_payout_cap: round_cap,
        game_daily_loss_limit: config.max_daily_loss_coins,
      };
    }),
  );

type PlayerRow = { players: number; ahead: number };
type NewRow = { stat_date: string; new_players: number; returning_players: number; players: number; ahead: number };

/** Real-player figures: how many are ahead, and new vs returning per day. */
const playerFigures = async (business_date: string) => {
  const from_7 = shiftDateString(business_date, -6);
  const from_30 = shiftDateString(business_date, -29);
  const chart_dates = dateRangeEndingAt(business_date, 14);
  const [ahead_7, ahead_30, by_day] = await Promise.all([
    prisma.$queryRaw<PlayerRow[]>(Prisma.sql`
      SELECT COUNT(*)::int AS players, (COUNT(*) FILTER (WHERE paid > wagered))::int AS ahead FROM (
        SELECT user_id, SUM(total_wagered) AS wagered, SUM(total_paid_out) AS paid
        FROM daily_player_game_stats
        WHERE stat_date >= ${from_7} AND stat_date <= ${business_date} AND game_code <> ${ALL_GAMES_CODE}
          AND user_id NOT IN (SELECT id FROM game_bots)
        GROUP BY user_id HAVING SUM(total_wagered) > 0) t`),
    prisma.$queryRaw<PlayerRow[]>(Prisma.sql`
      SELECT COUNT(*)::int AS players, (COUNT(*) FILTER (WHERE paid > wagered))::int AS ahead FROM (
        SELECT user_id, SUM(total_wagered) AS wagered, SUM(total_paid_out) AS paid
        FROM daily_player_game_stats
        WHERE stat_date >= ${from_30} AND stat_date <= ${business_date} AND game_code <> ${ALL_GAMES_CODE}
          AND user_id NOT IN (SELECT id FROM game_bots)
        GROUP BY user_id HAVING SUM(total_wagered) > 0) t`),
    prisma.$queryRaw<NewRow[]>(Prisma.sql`
      WITH firsts AS (
        SELECT user_id, MIN(stat_date) AS first_date FROM daily_player_game_stats
        WHERE game_code <> ${ALL_GAMES_CODE} AND user_id NOT IN (SELECT id FROM game_bots)
        GROUP BY user_id
      ), days AS (
        SELECT d.user_id, d.stat_date, SUM(d.total_wagered) AS wagered, SUM(d.total_paid_out) AS paid
        FROM daily_player_game_stats d
        WHERE d.stat_date IN (${Prisma.join(chart_dates)}) AND d.game_code <> ${ALL_GAMES_CODE}
          AND d.user_id NOT IN (SELECT id FROM game_bots)
        GROUP BY d.user_id, d.stat_date
      )
      SELECT days.stat_date,
        (COUNT(*) FILTER (WHERE firsts.first_date = days.stat_date))::int AS new_players,
        (COUNT(*) FILTER (WHERE firsts.first_date < days.stat_date))::int AS returning_players,
        COUNT(*)::int AS players,
        (COUNT(*) FILTER (WHERE days.paid > days.wagered))::int AS ahead
      FROM days JOIN firsts ON firsts.user_id = days.user_id
      GROUP BY days.stat_date`),
  ]);
  const by_date = new Map(by_day.map((row) => [row.stat_date, row]));
  return {
    last_7_days: { players: ahead_7[0]?.players ?? 0, ahead: ahead_7[0]?.ahead ?? 0 },
    last_30_days: { players: ahead_30[0]?.players ?? 0, ahead: ahead_30[0]?.ahead ?? 0 },
    today: { players: by_date.get(business_date)?.players ?? 0, ahead: by_date.get(business_date)?.ahead ?? 0 },
    daily: chart_dates.map((date) => ({
      date,
      new_players: by_date.get(date)?.new_players ?? 0,
      returning_players: by_date.get(date)?.returning_players ?? 0,
      players: by_date.get(date)?.players ?? 0,
      ahead: by_date.get(date)?.ahead ?? 0,
    })),
  };
};

/** Month profit per day against the straight-line pace to the target deadline day (default 20th). */
const monthChart = async (
  month_start: string,
  business_date: string,
  days_in_month: number,
  target: bigint,
  target_day: number,
) => {
  const effective_target_day = Math.max(1, Math.min(target_day, days_in_month));
  const rows = await prisma.dailyGameHouseStat.groupBy({
    by: ['stat_date'],
    where: { stat_date: { gte: month_start, lte: business_date }, game_code: { not: ALL_GAMES_CODE } },
    _sum: { total_wagered: true, total_paid_out: true },
  });
  const by_date = new Map(rows.map((row) => [row.stat_date, row._sum]));
  let cumulative = 0n;
  const out = [];
  for (let date = month_start, day = 1; date <= business_date; date = shiftDateString(date, 1), day += 1) {
    const sum = by_date.get(date);
    const wagered = sum?.total_wagered ?? 0n;
    const profit = wagered - (sum?.total_paid_out ?? 0n);
    cumulative += profit;
    out.push({
      date,
      wagered,
      profit,
      rtp_pct: wagered > 0n ? Number(((Number(wagered - profit) / Number(wagered)) * 100).toFixed(1)) : null,
      cumulative_profit: cumulative,
      pace_profit: BigInt(Math.round((Number(target) * Math.min(day, effective_target_day)) / effective_target_day)),
    });
  }
  return out;
};

type TopProfitableRow = {
  user_id: string;
  month_net: string;
  lifetime_net: string;
  small_wins_only: boolean;
  display_name: string | null;
  external_user_id: string | null;
  app_name: string | null;
};

/** Real players currently in highest profit (this month or lifetime) or manually set to small-wins-only. */
const topProfitablePlayers = async (
  month_start: string,
  business_date: string,
  day_of_month: number,
  days_in_month: number,
  config: HouseBalanceConfig,
) => {
  const rows = await prisma.$queryRaw<TopProfitableRow[]>(Prisma.sql`
    WITH month_totals AS (
      SELECT user_id, SUM(total_paid_out - total_wagered) AS month_net
      FROM daily_player_game_stats
      WHERE stat_date >= ${month_start}
        AND stat_date <= ${business_date}
        AND game_code <> ${ALL_GAMES_CODE}
        AND user_id NOT IN (SELECT id FROM game_bots)
      GROUP BY user_id
    ),
    combined AS (
      SELECT
        COALESCE(m.user_id, r.user_id) AS user_id,
        COALESCE(m.month_net, 0) AS month_net,
        COALESCE(r.lifetime_net_profit, 0) AS lifetime_net,
        COALESCE(r.small_wins_only, false) AS small_wins_only
      FROM month_totals m
      FULL OUTER JOIN (
        SELECT user_id, lifetime_net_profit, small_wins_only
        FROM game_player_risk_states
        WHERE (lifetime_net_profit > 0 OR small_wins_only = true)
          AND user_id NOT IN (SELECT id FROM game_bots)
      ) r ON r.user_id = m.user_id
      WHERE COALESCE(m.month_net, 0) > 0
         OR COALESCE(r.lifetime_net_profit, 0) > 0
         OR COALESCE(r.small_wins_only, false) = true
    )
    SELECT
      c.user_id,
      c.month_net::text AS month_net,
      c.lifetime_net::text AS lifetime_net,
      c.small_wins_only,
      pu.display_name,
      pu.external_user_id,
      pa.app_name
    FROM combined c
    LEFT JOIN platform_users pu ON pu.id = c.user_id
    LEFT JOIN platform_apps pa ON pa.id = pu.platform_app_id
    ORDER BY c.small_wins_only DESC, GREATEST(c.month_net, c.lifetime_net) DESC
    LIMIT 15
  `);

  return rows.map((row) => {
    const month_net = BigInt(row.month_net);
    const lifetime_net = BigInt(row.lifetime_net);
    const rule = evaluateUserRoundWinRule(
      { user_id: row.user_id, month_net, lifetime_net, small_wins_only: row.small_wins_only },
      { max_user_monthly_profit_coins: config.max_user_monthly_profit_coins, day_of_month, days_in_month },
    );
    return {
      user_id: row.user_id,
      display_name: row.display_name,
      external_user_id: row.external_user_id,
      app_name: row.app_name,
      month_net: month_net.toString(),
      lifetime_net: lifetime_net.toString(),
      small_wins_only: row.small_wins_only,
      tier: rule.tier,
      max_net_win_per_round: rule.max_net_win !== null ? rule.max_net_win.toString() : null,
    };
  });
};

const setPlayerSmallWinsOnly = async (
  user_id: string,
  body: PlayerSmallWinsToggleBody,
  context: AdminAuditContext,
) => {
  if (!context.admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');
  if (!isGameApprovalExempt(context.actor_role)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only a game admin can change player win limits');
  }
  const trimmed = user_id.trim();
  const bot = await prisma.gameBot.findUnique({ where: { id: trimmed }, select: { id: true } });
  if (bot) throw new AppError(httpStatus.BAD_REQUEST, 'Bots do not have player profit limits');

  await prisma.$transaction(async (tx) => {
    const existing = await tx.gamePlayerRiskState.findUnique({ where: { user_id: trimmed } });
    await tx.gamePlayerRiskState.upsert({
      where: { user_id: trimmed },
      create: { user_id: trimmed, small_wins_only: body.small_wins_only },
      update: { small_wins_only: body.small_wins_only },
    });
    await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
      action: 'house_balance.player_small_wins.updated',
      entity_type: 'game_player_risk_state',
      entity_id: trimmed,
      old_values: { small_wins_only: existing?.small_wins_only ?? false },
      new_values: { small_wins_only: body.small_wins_only, reason: body.reason ?? 'Toggled from balance system' },
    });
  });

  return { user_id: trimmed, small_wins_only: body.small_wins_only };
};

const dashboard = async () => {
  const [{ config, updated_at }, month] = await Promise.all([getBalanceConfig(), loadMonthFigures()]);
  const default_config = await loadGameHouseProfitConfig('default');
  const pacing = pacingFor(config, month);
  const daily = dailyPacingFor(config, month);
  const paced_pct = config.pacing_mode === 'daily_margin' ? daily.rtp_pct : pacing.rtp_pct;
  const [games, players, chart, pending_rows, top_profitable_players] = await Promise.all([
    gameLimits(),
    playerFigures(month.business_date),
    monthChart(
      month.month_start,
      month.business_date,
      month.days_in_month,
      config.monthly_profit_target_coins,
      config.monthly_target_day,
    ),
    prisma.$queryRaw<Array<{ pending: string }>>(Prisma.sql`
      SELECT COALESCE(SUM(GREATEST(0, (reserved_payout - actual_payout) - (reserved_stake - actual_stake))), 0)::text AS pending
      FROM house_outcome_plan_rounds WHERE status = 'reserved'`),
    topProfitablePlayers(month.month_start, month.business_date, month.day_of_month, month.days_in_month, config),
  ]);
  const last_decisions = redisClient.isReady
    ? await Promise.all(
        HOUSE_PROFIT_PLAYABLE_GAMES.map(async (game_code) => {
          const last = await redisClient.hGetAll(steeringLastKey(game_code));
          return { game_code, mode: last?.mode ?? null, reason: last?.reason ?? null, decided_at: last?.decided_at ?? null };
        }),
      )
    : [];
  const loss_room = globalLossRoom({
    global_daily_loss_limit: config.global_daily_loss_limit_coins,
    today_profit: month.today_profit,
    month_profit: month.month_profit,
    month_floor: config.month_floor_coins,
    pending: BigInt(pending_rows[0]?.pending ?? '0'),
  });

  return {
    config,
    updated_at,
    defaults: DEFAULT_HOUSE_BALANCE_CONFIG,
    month: {
      business_date: month.business_date,
      month_start: month.month_start,
      days_in_month: month.days_in_month,
      days_elapsed: Number(month.days_elapsed.toFixed(2)),
      wagered: month.month_wagered,
      paid_out: month.month_paid_out,
      profit: month.month_profit,
      rtp_pct: month.month_wagered > 0n ? Number(((Number(month.month_paid_out) / Number(month.month_wagered)) * 100).toFixed(2)) : null,
      today_profit: month.today_profit,
      avg_daily_wager: month.avg_daily_wager,
      target: config.monthly_profit_target_coins,
    },
    pacing: {
      ...pacing,
      /** What rounds use right now (override, paced, or the fair-mode RTP when the system is off). */
      rtp_in_use_pct: config.enabled ? balanceRtpPct(config, { rtp_pct: paced_pct }, default_config.target_player_rtp_pct) : default_config.target_player_rtp_pct,
      /** What the current mode would use if the system were on. */
      mode_rtp_pct: paced_pct,
    },
    today: {
      wagered: month.today_wagered,
      paid_out: month.today_paid_out,
      profit: month.today_profit,
      actual_rtp_pct: month.today_wagered > 0n ? Number(((Number(month.today_paid_out) / Number(month.today_wagered)) * 100).toFixed(2)) : null,
      day_fraction_done: Number(month.day_fraction_done.toFixed(3)),
      paced_rtp_pct: daily.rtp_pct,
      raw_rtp_pct: daily.raw_rtp_pct,
      base_rtp_pct: daily.base_rtp_pct,
      target_paid_out: daily.today_target_paid_out,
      owed_to_players: daily.owed_to_players,
    },
    limits: {
      global_loss_room: loss_room,
      today_loss_used: month.today_profit < 0n ? -month.today_profit : 0n,
      games,
    },
    players,
    top_profitable_players,
    chart,
    last_decisions,
  };
};

export default { getBalanceConfig, update, history, dashboard, setPlayerSmallWinsOnly };
