import httpStatus from 'http-status';
import { Prisma } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { isGameApprovalExempt } from '@/modules/admin/admin.permissions';
import { writeAdminAudit, type AdminAuditContext } from '@/modules/admin/admin.services';
import { canAlwaysAvoidLoss, type PlanDirection } from '@/modules/game-bot/outcome-plan-picker';
import {
  budgetRoom,
  databaseNow,
  loadDailyRoom,
  loadPlanStatsForDates,
  loadPlansTotals,
  newPlanGroupId,
  OUTCOME_PLANS_FIRST_START,
  type PlanTotals,
} from '@/modules/game-bot/outcome-plan.service';
import { loadPlanReadyGames } from '@/modules/game-bot/outcome-plan-worker';
import {
  BIG_WINS_MULTIPLIER,
  getRolling7DayHouseStat,
  percentOfCoins,
  withoutPlanRounds,
} from '@/modules/game-bot/profit-steering.service';
import { businessDateString, dateRangeEndingAt } from '@/utils/business-date';
import { stableRequestHash } from '@/utils/hash';
import { getEffectiveBotPolicy } from './bot-policy-admin.services';
import type { PlanPreviewBody, PlanStartBody } from './house-outcome-plan.validation';
import { getEffectiveConfig } from './house-profit.services';
import { HOUSE_PROFIT_PLAYABLE_GAMES, type HouseProfitGameCode } from './house-profit.validation';

const AUDIT_ENTITY = 'house_outcome_plan';
const HISTORY_SIZE = 30;

type GameCode = Exclude<HouseProfitGameCode, 'default'>;

/**
 * blocker: must be fixed before a plan can start
 * warning: worth a look
 * handled: a normal rule the plan sets aside by itself
 * after:   what applies again once the plan ends
 */
export type ReminderLevel = 'blocker' | 'warning' | 'handled' | 'after';

/** One setting to change, and the value that resolves the reminder. */
export type SuggestedChange = {
  target: 'house_profit' | 'bot_policy';
  field: string;
  current: string | number | boolean;
  /** null = the admin's own choice. */
  suggested: string | number | boolean | null;
  /** A higher value works too. */
  at_least: boolean;
};

/** The admin panel turns each code into a plain-Bangla explanation. */
export type Reminder = {
  code:
    | 'WORKER_NOT_READY'
    | 'BOT_POLICY_OFF'
    | 'PLAN_RUNNING'
    | 'UNSAFE_PAYOUTS'
    | 'DAILY_LIMIT_USED'
    | 'ROUND_CAP_LOW'
    | 'DAILY_LIMIT_BELOW_BUDGET'
    | 'WIN_TARGETS_ACTIVE'
    | 'WEEKLY_GUARANTEE'
    | 'RTP_LIMITS'
    | 'ANTI_PROFIT'
    | 'GIVE_BACK'
    | 'COOLING_AND_JACKPOT'
    | 'AFTER_NORMAL_TARGET'
    | 'AFTER_RECOVERY'
    | 'AFTER_ANTI_PROFIT'
    | 'AFTER_GIVE_BACK';
  level: ReminderLevel;
  game_code: GameCode;
  values: Record<string, string | number>;
  /** Which settings to open to change this. */
  fix: 'house_profit' | 'bot_policy' | 'win_targets' | null;
  /** Every setting that has to change (all of them, not just one). */
  changes: SuggestedChange[];
};

type PayoutRow = { config_version_id: string; payout_numerator: bigint; payout_denominator: bigint; max_round_bet: bigint };

/** Payouts of the published config, and of the config the current round uses. */
export const loadLivePayouts = (game_code: GameCode): Promise<PayoutRow[]> => {
  const prefix = game_code.replaceAll('-', '_');
  const table = (suffix: string) => Prisma.raw(`${prefix}_${suffix}`);
  const payout = game_code === 'teen-patti'
    ? Prisma.sql`c.winner_payout_bps::bigint AS payout_numerator, 10000::bigint AS payout_denominator`
    : Prisma.sql`o.payout_numerator, o.payout_denominator`;
  return prisma.$queryRaw<PayoutRow[]>(Prisma.sql`
    SELECT c.id AS config_version_id, ${payout}, c.max_round_bet
    FROM ${table('config_versions')} c
    JOIN ${table('option_versions')} o ON o.config_version_id = c.id AND o.is_enabled
    WHERE c.id IN (
      SELECT s.active_config_version_id FROM ${table('runtime_state')} s
      UNION
      SELECT r.config_version_id FROM ${table('runtime_state')} s JOIN ${table('rounds')} r ON r.id = s.current_round_id
    )
    ORDER BY c.id, o.display_order`);
};

const payoutsAreSafe = (rows: PayoutRow[]): boolean => {
  const by_config = new Map<string, PayoutRow[]>();
  for (const row of rows) by_config.set(row.config_version_id, [...(by_config.get(row.config_version_id) ?? []), row]);
  return by_config.size > 0 && [...by_config.values()].every(canAlwaysAvoidLoss);
};

/** Payout, and net cost, of the biggest allowed bet winning on the lowest-paying option. */
const smallestMaxWin = (rows: PayoutRow[]): { win: bigint; net_loss: bigint } =>
  rows.reduce<{ win: bigint; net_loss: bigint } | null>((min, row) => {
    const win = (row.max_round_bet * row.payout_numerator) / row.payout_denominator;
    return min === null || win < min.win ? { win, net_loss: win - row.max_round_bet } : min;
  }, null) ?? { win: 0n, net_loss: 0n };

const divideUp = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/**
 * The round cap is the lower of two settings (profit rules and bot policy),
 * scaled by big_wins_mode. Lists each one that is too low for `needed`.
 */
const roundCapChanges = (
  config: Pick<GameState['config'], 'max_daily_loss_coins' | 'round_payout_cap_pct_of_daily_loss' | 'big_wins_mode'>,
  policy_cap: bigint,
  needed: bigint,
): SuggestedChange[] => {
  const factor = BIG_WINS_MULTIPLIER[config.big_wins_mode];
  const base = divideUp(needed * factor.denominator, factor.numerator);
  const daily = config.max_daily_loss_coins;
  const pct = config.round_payout_cap_pct_of_daily_loss;
  const rule_cap = percentOfCoins(daily, pct);
  const changes: SuggestedChange[] = [];
  if (rule_cap > 0n && rule_cap < base) {
    // The percentage cannot go above 100, so a small daily limit has to grow too.
    const pct_needed = base > daily ? 100 : Number(divideUp(base * 10_000n, daily)) / 100;
    if (base > daily) {
      changes.push({ target: 'house_profit', field: 'max_daily_loss_coins', current: daily.toString(), suggested: base.toString(), at_least: true });
    }
    if (pct < pct_needed) {
      changes.push({ target: 'house_profit', field: 'round_payout_cap_pct_of_daily_loss', current: pct, suggested: pct_needed, at_least: true });
    }
  }
  if (policy_cap < base) {
    changes.push({ target: 'bot_policy', field: 'max_human_payout_per_round', current: policy_cap.toString(), suggested: base.toString(), at_least: true });
  }
  return changes;
};

const loadGameState = async (game_code: GameCode, now: Date) => {
  const today = businessDateString(now);
  const [ready_games, config, policy, active, payouts, targets, week, week_plans] = await Promise.all([
    loadPlanReadyGames([game_code]),
    getEffectiveConfig(game_code),
    getEffectiveBotPolicy(game_code),
    prisma.houseOutcomePlan.findFirst({ where: { game_code, status: 'active' } }),
    loadLivePayouts(game_code),
    prisma.playerWinTarget.findMany({
      where: { status: 'active', game_code: { in: ['all', game_code] } },
      select: { target_coins: true, won_coins: true },
    }),
    getRolling7DayHouseStat(game_code, today),
    loadPlanStatsForDates(game_code, dateRangeEndingAt(today, 7)),
  ]);
  return {
    worker_ready: ready_games.has(game_code),
    config: config.config,
    policy: policy.policy,
    // A plan past its end time is over even if no round has closed it yet.
    active: active && (!active.ends_at || active.ends_at > now) ? active : null,
    payouts,
    targets,
    normal_week: withoutPlanRounds(week, week_plans),
    daily_room: await loadDailyRoom(game_code, today, config.config.max_daily_loss_coins),
  };
};
type GameState = Awaited<ReturnType<typeof loadGameState>>;

/** Everything an admin should know about a plan on this game. */
export const buildReminders = (
  game_code: GameCode,
  state: GameState,
  plan: { loss_budget: bigint | null; starts_today: boolean; running: boolean },
): Reminder[] => {
  const { config, policy } = state;
  const list: Reminder[] = [];
  const add = (code: Reminder['code'], level: ReminderLevel, values: Reminder['values'] = {}, fix: Reminder['fix'] = null, changes: SuggestedChange[] = []) =>
    list.push({ code, level, game_code, values, fix, changes });
  const rule = (
    field: keyof typeof config,
    suggested: SuggestedChange['suggested'],
    at_least = false,
  ): SuggestedChange => {
    const current = config[field];
    return { target: 'house_profit', field, current: typeof current === 'bigint' ? current.toString() : current, suggested, at_least };
  };
  const biggest = smallestMaxWin(state.payouts);

  if (!state.worker_ready) add('WORKER_NOT_READY', plan.running ? 'warning' : 'blocker');
  if (!policy.enabled) add('BOT_POLICY_OFF', 'blocker', {}, 'bot_policy', [
    { target: 'bot_policy', field: 'enabled', current: false, suggested: true, at_least: false },
  ]);
  if (state.active && !plan.running) add('PLAN_RUNNING', 'blocker');
  if (!payoutsAreSafe(state.payouts)) add('UNSAFE_PAYOUTS', 'blocker');
  if (plan.starts_today && state.daily_room <= 0n) {
    // Covers what is already lost today, plus the plan budget (or one big win).
    const room = plan.loss_budget ?? (biggest.net_loss > 0n ? biggest.net_loss : 1n);
    const limit = config.max_daily_loss_coins - state.daily_room + room;
    add('DAILY_LIMIT_USED', plan.running ? 'warning' : 'blocker', { limit: config.max_daily_loss_coins.toString() }, 'house_profit', [
      rule('max_daily_loss_coins', limit.toString(), true),
    ]);
  }

  const factor = BIG_WINS_MULTIPLIER[config.big_wins_mode];
  const rule_cap = percentOfCoins(config.max_daily_loss_coins, config.round_payout_cap_pct_of_daily_loss);
  const base_cap = rule_cap > 0n && rule_cap < policy.max_human_payout_per_round ? rule_cap : policy.max_human_payout_per_round;
  const round_cap = (base_cap * factor.numerator) / factor.denominator;
  if (round_cap < biggest.win) {
    // With a small budget, higher caps would not allow this win anyway.
    const budget_stops_it = plan.loss_budget !== null && plan.loss_budget < biggest.net_loss;
    add(
      'ROUND_CAP_LOW',
      'warning',
      {
        cap: round_cap.toString(),
        needed: biggest.win.toString(),
        ...(budget_stops_it ? { net_loss: biggest.net_loss.toString(), budget: String(plan.loss_budget) } : {}),
      },
      base_cap === rule_cap ? 'house_profit' : 'bot_policy',
      roundCapChanges(config, policy.max_human_payout_per_round, biggest.win),
    );
  }
  if (plan.loss_budget !== null && config.max_daily_loss_coins < plan.loss_budget) {
    add('DAILY_LIMIT_BELOW_BUDGET', 'warning', { limit: config.max_daily_loss_coins.toString(), budget: plan.loss_budget.toString() }, 'house_profit', [
      rule('max_daily_loss_coins', plan.loss_budget.toString(), true),
    ]);
  }
  if (state.targets.length) {
    const left = state.targets.reduce((sum, t) => (t.target_coins > t.won_coins ? sum + t.target_coins - t.won_coins : sum), 0n);
    add('WIN_TARGETS_ACTIVE', 'warning', { count: state.targets.length, coins: left.toString() }, 'win_targets');
  }

  if (config.weekly_guarantee_enabled) add('WEEKLY_GUARANTEE', 'handled', { min_pct: config.min_weekly_profit_pct });
  add('RTP_LIMITS', 'handled', { floor: config.rtp_floor_pct, ceiling: config.rtp_ceiling_pct });
  if (config.anti_profit_exit_enabled) add('ANTI_PROFIT', 'handled');
  if (config.give_back_lost_pct > 0) add('GIVE_BACK', 'handled', { pct: config.give_back_lost_pct });
  add('COOLING_AND_JACKPOT', 'handled');

  add('AFTER_NORMAL_TARGET', 'after', { profit_pct: config.target_house_profit_pct }, 'house_profit', [
    rule('target_house_profit_pct', null),
  ]);
  const week = state.normal_week;
  if (
    config.weekly_guarantee_enabled &&
    week.total_wagered > config.weekly_min_wagered_coins &&
    week.house_kept_pct < config.min_weekly_profit_pct
  ) {
    // Rounded down, so 54.996% is never shown as the 55% it missed.
    add('AFTER_RECOVERY', 'after', { kept_pct: Math.floor(week.house_kept_pct * 100) / 100, min_pct: config.min_weekly_profit_pct }, 'house_profit', [
      rule('weekly_guarantee_enabled', false),
    ]);
  }
  if (config.anti_profit_exit_enabled) add('AFTER_ANTI_PROFIT', 'after', {}, 'house_profit', [rule('anti_profit_exit_enabled', false)]);
  if (config.give_back_lost_pct > 0) add('AFTER_GIVE_BACK', 'after', { pct: config.give_back_lost_pct }, 'house_profit', [rule('give_back_lost_pct', 0)]);
  return list;
};

const planStart = (now: Date) => (now > OUTCOME_PLANS_FIRST_START ? now : OUTCOME_PLANS_FIRST_START);
const planEnd = (starts_at: Date, hours: number | null) =>
  hours === null ? null : new Date(starts_at.getTime() + hours * 60 * 60 * 1000);

const toBudget = (value: string | null) => (value === null ? null : BigInt(value));

/** Checks a plan and lists every reminder. Saves nothing. */
const preview = async (body: PlanPreviewBody) => {
  const now = await databaseNow();
  const starts_at = planStart(now);
  const starts_today = businessDateString(starts_at) === businessDateString(now);
  const games = [...body.games].sort((a, b) => a.game_code.localeCompare(b.game_code));
  const states = await Promise.all(games.map((game) => loadGameState(game.game_code as GameCode, now)));

  const reminders = games.flatMap((game, index) =>
    buildReminders(game.game_code as GameCode, states[index]!, {
      loss_budget: toBudget(game.loss_budget_coins),
      starts_today,
      running: false,
    }),
  );
  // Changes whenever the request, or any setting the admin was shown, changes.
  const fingerprint = stableRequestHash({
    direction: body.direction,
    target_pct: body.target_pct,
    duration_hours: body.duration_hours,
    games: games.map((game, index) => {
      const state = states[index]!;
      return { ...game, config: state.config, policy: state.policy, active_plan: state.active?.id ?? null, payouts: state.payouts };
    }),
    blockers: reminders.filter((item) => item.level === 'blocker').map((item) => `${item.game_code}:${item.code}`),
    win_targets: reminders.filter((item) => item.code === 'WIN_TARGETS_ACTIVE').map((item) => `${item.game_code}:${item.values.count}`),
  });
  const total_budget = games.reduce((sum, game) => sum + (toBudget(game.loss_budget_coins) ?? 0n), 0n);
  return {
    fingerprint,
    can_start: !reminders.some((item) => item.level === 'blocker'),
    starts_at,
    ends_at: planEnd(starts_at, body.duration_hours),
    total_budget,
    reminders,
  };
};

const requireManager = (context: AdminAuditContext): string => {
  if (!context.admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');
  if (!isGameApprovalExempt(context.actor_role)) {
    throw new AppError(httpStatus.FORBIDDEN, 'Your role cannot start or stop profit/loss plans');
  }
  return context.admin_user_id;
};

const start = async (body: PlanStartBody, context: AdminAuditContext) => {
  const admin_user_id = requireManager(context);
  const { fingerprint, reason, confirm_total_budget, ...request } = body;
  const checked = await preview(request);
  if (checked.fingerprint !== fingerprint) {
    throw new AppError(httpStatus.CONFLICT, 'Settings changed after the plan was checked; check it again');
  }
  if (!checked.can_start) throw new AppError(httpStatus.CONFLICT, 'Fix the blocking reminders before starting the plan');
  if (request.direction === 'loss' && toBudget(confirm_total_budget) !== checked.total_budget) {
    throw new AppError(httpStatus.BAD_REQUEST, 'The confirmed total budget does not match the plan budget');
  }

  const group_id = newPlanGroupId();
  const game_codes = request.games.map((game) => game.game_code);
  try {
    await prisma.$transaction(async (tx) => {
      const now = await databaseNow(tx);
      const starts_at = planStart(now);
      await tx.houseOutcomePlan.updateMany({
        where: { game_code: { in: game_codes }, status: 'active', ends_at: { lte: now } },
        data: { status: 'completed', end_reason: 'time', ended_at: now },
      });
      for (const game of request.games) {
        const plan = await tx.houseOutcomePlan.create({
          data: {
            group_id,
            game_code: game.game_code,
            direction: request.direction,
            target_bps: Math.round(request.target_pct * 100),
            loss_budget_coins: toBudget(game.loss_budget_coins),
            starts_at,
            ends_at: planEnd(starts_at, request.duration_hours),
            reason,
            created_by_admin_id: admin_user_id,
          },
        });
        await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
          action: 'house_outcome_plan.started',
          entity_type: AUDIT_ENTITY,
          entity_id: plan.id,
          new_values: {
            group_id,
            game_code: plan.game_code,
            direction: plan.direction,
            target_pct: request.target_pct,
            loss_budget_coins: game.loss_budget_coins,
            starts_at: starts_at.toISOString(),
            ends_at: plan.ends_at?.toISOString() ?? null,
            reason,
          },
        });
      }
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new AppError(httpStatus.CONFLICT, 'A profit/loss plan is already running for this game');
    }
    throw error;
  }
  return list();
};

/** Stops the given plan, or every running one. A drawn round keeps its result. */
const stopPlans = async (id: string | null, reason: string, context: AdminAuditContext) => {
  const admin_user_id = requireManager(context);
  const stopped = await prisma.$transaction(async (tx) => {
    const plans = await tx.houseOutcomePlan.findMany({
      where: { status: 'active', ...(id ? { id } : {}) },
      select: { id: true, game_code: true },
      orderBy: { game_code: 'asc' },
    });
    const ended_at = await databaseNow(tx);
    let count = 0;
    for (const plan of plans) {
      const updated = await tx.houseOutcomePlan.updateMany({
        where: { id: plan.id, status: 'active' },
        data: { status: 'stopped', end_reason: 'admin', ended_at, ended_by_admin_id: admin_user_id },
      });
      if (!updated.count) continue;
      count += 1;
      await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
        action: 'house_outcome_plan.stopped',
        entity_type: AUDIT_ENTITY,
        entity_id: plan.id,
        new_values: { game_code: plan.game_code, reason },
      });
    }
    return count;
  });
  if (id && !stopped) throw new AppError(httpStatus.NOT_FOUND, 'Profit/loss plan not found or already ended');
  return list();
};

type PlanRecord = NonNullable<Awaited<ReturnType<typeof prisma.houseOutcomePlan.findFirst>>>;
const EMPTY_TOTALS: PlanTotals = { wagered: 0n, paid_out: 0n, rounds: 0, unreachable_rounds: 0, limited_rounds: 0 };

const present = (plan: PlanRecord, totals: PlanTotals, now: Date) => {
  const expired = plan.status === 'active' && plan.ends_at !== null && plan.ends_at <= now;
  const room = budgetRoom(plan, totals);
  const profit = totals.wagered - totals.paid_out;
  return {
    id: plan.id,
    group_id: plan.group_id,
    game_code: plan.game_code as GameCode,
    direction: plan.direction as PlanDirection,
    target_pct: plan.target_bps / 100,
    loss_budget_coins: plan.loss_budget_coins,
    budget_left: room === null ? null : room > 0n ? room : 0n,
    starts_at: plan.starts_at,
    ends_at: plan.ends_at,
    state: expired ? ('completed' as const) : plan.status !== 'active' ? (plan.status as 'completed' | 'stopped') : now < plan.starts_at ? ('scheduled' as const) : ('running' as const),
    end_reason: expired ? 'time' : plan.end_reason,
    ended_at: expired ? plan.ends_at : plan.ended_at,
    reason: plan.reason,
    created_at: plan.created_at,
    totals: {
      ...totals,
      house_profit: profit,
      house_kept_pct: totals.wagered > 0n ? Number(((Number(profit) / Number(totals.wagered)) * 100).toFixed(1)) : null,
    },
  };
};

/** Every game with its plan (if any) and reminders, plus recent plans. */
const list = async () => {
  const now = await databaseNow();
  const [states, recent] = await Promise.all([
    Promise.all(HOUSE_PROFIT_PLAYABLE_GAMES.map((game_code) => loadGameState(game_code, now))),
    prisma.houseOutcomePlan.findMany({ orderBy: { created_at: 'desc' }, take: HISTORY_SIZE }),
  ]);
  const running = states.flatMap((state) => (state.active ? [state.active] : []));
  const totals = await loadPlansTotals([...new Set([...running, ...recent].map((plan) => plan.id))]);
  const show = (plan: PlanRecord) => present(plan, totals.get(plan.id) ?? EMPTY_TOTALS, now);
  const running_ids = new Set(running.map((plan) => plan.id));
  const today = businessDateString(now);

  return {
    now,
    first_start: OUTCOME_PLANS_FIRST_START,
    games: HOUSE_PROFIT_PLAYABLE_GAMES.map((game_code, index) => {
      const state = states[index]!;
      return {
        game_code,
        normal_target_pct: state.config.target_house_profit_pct,
        plan: state.active ? show(state.active) : null,
        reminders: state.active
          ? buildReminders(game_code, state, {
              loss_budget: state.active.loss_budget_coins,
              starts_today: businessDateString(state.active.starts_at) <= today,
              running: true,
            })
          : [],
      };
    }),
    history: recent.filter((plan) => !running_ids.has(plan.id)).map(show),
  };
};

export default { list, preview, start, stopPlans };
