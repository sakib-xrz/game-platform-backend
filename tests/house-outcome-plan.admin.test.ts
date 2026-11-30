import { describe, expect, it } from 'vitest';
import { buildReminders } from '@/modules/game-admin/house-outcome-plan.services';
import { planPreviewSchema, planStartSchema } from '@/modules/game-admin/house-outcome-plan.validation';
import HouseOutcomePlanService from '@/modules/game-admin/house-outcome-plan.services';
import { DEFAULT_BOT_POLICY } from '@/modules/game-bot/bot-policy';
import { DEFAULT_HOUSE_PROFIT_CONFIG } from '@/modules/game-bot/profit-steering.service';

const loss = { direction: 'loss', target_pct: 10, duration_hours: 24, games: [{ game_code: 'greedy', loss_budget_coins: '50000' }] };
const profit = { direction: 'profit', target_pct: 10, duration_hours: null, games: [{ game_code: 'greedy', loss_budget_coins: null }] };
const ok = (body: unknown) => planPreviewSchema.safeParse({ body }).success;

describe('plan input', () => {
  it('accepts valid profit and loss plans at their limits', () => {
    expect(ok(profit)).toBe(true);
    expect(ok({ ...profit, target_pct: 0 })).toBe(true);
    expect(ok({ ...profit, target_pct: 90 })).toBe(true);
    expect(ok({ ...loss, target_pct: 1 })).toBe(true);
    expect(ok({ ...loss, target_pct: 30, duration_hours: 168 })).toBe(true);
    expect(ok({ ...loss, target_pct: 12.55 })).toBe(true);
  });

  it.each([
    ['loss above 30%', { ...loss, target_pct: 30.01 }],
    ['loss below 1%', { ...loss, target_pct: 0.5 }],
    ['profit above 90%', { ...profit, target_pct: 91 }],
    ['negative profit', { ...profit, target_pct: -10 }],
    ['three decimals', { ...loss, target_pct: 10.123 }],
    ['loss longer than 7 days', { ...loss, duration_hours: 169 }],
    ['loss without an end', { ...loss, duration_hours: null }],
    ['loss without a budget', { ...loss, games: [{ game_code: 'greedy', loss_budget_coins: null }] }],
    ['zero budget', { ...loss, games: [{ game_code: 'greedy', loss_budget_coins: '0' }] }],
    ['number budget', { ...loss, games: [{ game_code: 'greedy', loss_budget_coins: 50000 }] }],
    ['same game twice', { ...loss, games: [loss.games[0], loss.games[0]] }],
    ['no games', { ...loss, games: [] }],
    ['the shared default', { ...loss, games: [{ game_code: 'default', loss_budget_coins: '5' }] }],
    ['unknown fields', { ...loss, starts_at: '2020-01-01' }],
  ])('rejects %s', (_label, body) => expect(ok(body)).toBe(false));

  it('needs a checked fingerprint and a reason to start', () => {
    const start = { ...loss, fingerprint: 'a'.repeat(64), reason: 'grow players', confirm_total_budget: '50000' };
    expect(planStartSchema.safeParse({ body: start }).success).toBe(true);
    expect(planStartSchema.safeParse({ body: { ...start, fingerprint: 'x' } }).success).toBe(false);
    expect(planStartSchema.safeParse({ body: { ...start, reason: ' ' } }).success).toBe(false);
    expect(planStartSchema.safeParse({ body: { ...start, duration_hours: null } }).success).toBe(false);
  });

  it('refuses roles that may not change profit rules directly', async () => {
    const context = { admin_user_id: 'a', actor_role: 'support' } as any;
    await expect(HouseOutcomePlanService.start({} as any, context)).rejects.toMatchObject({ statusCode: 403 });
    await expect(HouseOutcomePlanService.stopPlans(null, 'why', context)).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('plan reminders', () => {
  const payout = (mult: bigint, config_version_id = 'c1') => ({
    config_version_id, payout_numerator: mult, payout_denominator: 1n, max_round_bet: 10_000n,
  });
  const base = (): any => ({
    worker_ready: true,
    config: { ...DEFAULT_HOUSE_PROFIT_CONFIG },
    policy: { ...DEFAULT_BOT_POLICY },
    active: null,
    payouts: [payout(2n), payout(2n), payout(8n)],
    targets: [],
    normal_week: { total_wagered: 0n, total_paid_out: 0n, house_profit: 0n, house_kept_pct: 0, total_bets: 0, total_players: 0 },
    daily_room: 3_000_000n,
  });
  const plan = { loss_budget: 50_000n as bigint | null, starts_today: true, running: false };
  const codes = (state: any, level: string, over: Partial<typeof plan> = {}) =>
    buildReminders('lucky-77', state, { ...plan, ...over }).filter((item) => item.level === level).map((item) => item.code);

  it('has nothing to fix with healthy settings, and explains what the plan sets aside', () => {
    expect(codes(base(), 'blocker')).toEqual([]);
    expect(codes(base(), 'warning')).toEqual([]);
    expect(codes(base(), 'handled')).toEqual(['WEEKLY_GUARANTEE', 'RTP_LIMITS', 'ANTI_PROFIT', 'GIVE_BACK', 'COOLING_AND_JACKPOT']);
    expect(codes(base(), 'after')).toEqual(['AFTER_NORMAL_TARGET', 'AFTER_ANTI_PROFIT', 'AFTER_GIVE_BACK']);
  });

  it('blocks a start that could not work or could not be kept in budget', () => {
    expect(codes({ ...base(), policy: { ...DEFAULT_BOT_POLICY, enabled: false } }, 'blocker')).toEqual(['BOT_POLICY_OFF']);
    expect(codes({ ...base(), worker_ready: false }, 'blocker')).toEqual(['WORKER_NOT_READY']);
    expect(codes({ ...base(), worker_ready: false, active: { id: 'x' } }, 'warning', { running: true })).toEqual(['WORKER_NOT_READY']);
    expect(codes({ ...base(), active: { id: 'x' } }, 'blocker')).toEqual(['PLAN_RUNNING']);
    expect(codes({ ...base(), payouts: [] }, 'blocker')).toEqual(['UNSAFE_PAYOUTS']);
    // The published config is fine, but the running round's config is not.
    expect(codes({ ...base(), payouts: [...base().payouts, payout(3n, 'c2'), payout(3n, 'c2')] }, 'blocker')).toEqual(['UNSAFE_PAYOUTS']);
    expect(codes({ ...base(), daily_room: 0n }, 'blocker')).toEqual(['DAILY_LIMIT_USED']);
  });

  it("does not block tomorrow's plan on today's limit, nor a running plan on itself", () => {
    expect(codes({ ...base(), daily_room: 0n }, 'blocker', { starts_today: false })).toEqual([]);
    const running = { ...base(), active: { id: 'x' }, daily_room: 0n };
    expect(codes(running, 'blocker', { running: true })).toEqual([]);
    expect(codes(running, 'warning', { running: true })).toEqual(['DAILY_LIMIT_USED']);
  });

  it('warns about limits and win targets, pointing to the setting to change', () => {
    const state = {
      ...base(),
      policy: { ...DEFAULT_BOT_POLICY, max_human_payout_per_round: 19_999n },
      targets: [{ target_coins: 500n, won_coins: 200n }, { target_coins: 100n, won_coins: 150n }],
    };
    const warnings = buildReminders('lucky-77', state, { ...plan, loss_budget: 3_000_001n }).filter((i) => i.level === 'warning');
    expect(warnings.map((item) => [item.code, item.fix])).toEqual([
      ['ROUND_CAP_LOW', 'bot_policy'], ['DAILY_LIMIT_BELOW_BUDGET', 'house_profit'], ['WIN_TARGETS_ACTIVE', 'win_targets'],
    ]);
    expect(warnings[2]!.values).toEqual({ count: 2, coins: '300' });
  });

  it('warns that recovery mode will start after the plan only when normal rounds cause it', () => {
    const week = (kept: number) => ({ ...base(), normal_week: { ...base().normal_week, total_wagered: 200_000n, house_kept_pct: kept } });
    expect(codes(week(19.6), 'after')).toContain('AFTER_RECOVERY');
    expect(codes(week(55), 'after')).not.toContain('AFTER_RECOVERY');
    const close = buildReminders('lucky-77', week(54.996), plan).find((item) => item.code === 'AFTER_RECOVERY')!;
    expect(close.values.kept_pct).toBe(54.99);
    const off = week(19.6);
    off.config.weekly_guarantee_enabled = false;
    expect(codes(off, 'after')).not.toContain('AFTER_RECOVERY');
    expect(codes(off, 'handled')).not.toContain('WEEKLY_GUARANTEE');
  });

  /** Apply every suggested change, as an admin saving the forms would. */
  const apply = (state: any, reminder: { changes: any[] }) => {
    const next = { ...state, config: { ...state.config }, policy: { ...state.policy } };
    for (const change of reminder.changes) {
      const part = change.target === 'house_profit' ? next.config : next.policy;
      expect(part).toHaveProperty(change.field);
      part[change.field] = typeof part[change.field] === 'bigint' ? BigInt(change.suggested) : change.suggested;
    }
    if (next.config.max_daily_loss_coins !== state.config.max_daily_loss_coins) {
      next.daily_room += next.config.max_daily_loss_coins - state.config.max_daily_loss_coins;
    }
    return next;
  };
  const find = (state: any, code: string, over: Partial<typeof plan> = {}) =>
    buildReminders('lucky-77', state, { ...plan, ...over }).find((item) => item.code === code);

  it('lists both round-cap settings when both are too low (Monkey Wheel: 3 lakh vs 15 lakh)', () => {
    const state = { ...base(), payouts: [4n, 4n, 4n, 4n].map((mult) => ({ ...payout(mult), max_round_bet: 375_000n })) };
    const reminder = find(state, 'ROUND_CAP_LOW')!;
    expect(reminder.changes).toEqual([
      { target: 'house_profit', field: 'round_payout_cap_pct_of_daily_loss', current: 10, suggested: 50, at_least: true },
      { target: 'bot_policy', field: 'max_human_payout_per_round', current: '300000', suggested: '1500000', at_least: true },
    ]);
    // Changing only one of them does not help; changing both does.
    for (const change of reminder.changes) expect(find(apply(state, { changes: [change] }), 'ROUND_CAP_LOW')).toBeDefined();
    expect(find(apply(state, reminder), 'ROUND_CAP_LOW')).toBeUndefined();
  });

  it('suggests round caps that always work, for every mode, limit and rounding', () => {
    for (const mode of ['careful', 'balanced', 'open']) {
      for (const daily of [1n, 7n, 99_999n, 700_001n, 3_000_000n, 90_000_000n]) {
        for (const pct of [0.01, 3.33, 10, 100]) {
          for (const bet of [1n, 33_333n, 375_000n, 1_000_003n]) {
            const state = { ...base(), payouts: [4n, 4n, 4n, 4n].map((mult) => ({ ...payout(mult), max_round_bet: bet })) };
            Object.assign(state.config, { big_wins_mode: mode, max_daily_loss_coins: daily, round_payout_cap_pct_of_daily_loss: pct });
            const reminder = find(state, 'ROUND_CAP_LOW');
            if (!reminder) continue;
            expect(reminder.changes.length).toBeGreaterThan(0);
            const fixed = apply(state, reminder);
            expect(fixed.config.round_payout_cap_pct_of_daily_loss).toBeLessThanOrEqual(100);
            expect(find(fixed, 'ROUND_CAP_LOW')).toBeUndefined();
          }
        }
      }
    }
  });

  it('says when the plan budget would stop the big win anyway', () => {
    const state = { ...base(), payouts: [4n, 4n, 4n, 4n].map((mult) => ({ ...payout(mult), max_round_bet: 375_000n })) };
    expect(find(state, 'ROUND_CAP_LOW', { loss_budget: 1_124_999n })!.values).toMatchObject({ net_loss: '1125000', budget: '1124999' });
    expect(find(state, 'ROUND_CAP_LOW', { loss_budget: 1_125_000n })!.values).not.toHaveProperty('budget');
    expect(find(state, 'ROUND_CAP_LOW', { loss_budget: null })!.values).not.toHaveProperty('budget');
  });

  it('suggests values that clear every other reminder', () => {
    const week = { ...base().normal_week, total_wagered: 200_000n, house_kept_pct: 12 };
    const cases: Array<[string, any, Partial<typeof plan>]> = [
      ['BOT_POLICY_OFF', { ...base(), policy: { ...DEFAULT_BOT_POLICY, enabled: false } }, {}],
      ['DAILY_LIMIT_USED', { ...base(), daily_room: -250_000n }, {}],
      ['DAILY_LIMIT_USED', { ...base(), daily_room: 0n }, { loss_budget: null }],
      ['DAILY_LIMIT_BELOW_BUDGET', base(), { loss_budget: 3_000_001n }],
      ['AFTER_RECOVERY', { ...base(), normal_week: week }, {}],
      ['AFTER_ANTI_PROFIT', base(), {}],
      ['AFTER_GIVE_BACK', base(), {}],
    ];
    for (const [code, state, over] of cases) {
      const reminder = find(state, code, over)!;
      expect(reminder.changes.length).toBeGreaterThan(0);
      expect(find(apply(state, reminder), code, over)).toBeUndefined();
    }
    // Room for the whole budget, on top of what is already lost today.
    expect(apply(cases[1]![1], find(cases[1]![1], 'DAILY_LIMIT_USED')!).daily_room).toBe(50_000n);
    expect(find(base(), 'AFTER_NORMAL_TARGET')!.changes[0]).toMatchObject({ field: 'target_house_profit_pct', suggested: null });
  });
});
