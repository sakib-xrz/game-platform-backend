import { describe, expect, it } from 'vitest';
import { DEFAULT_HOUSE_PROFIT_CONFIG } from '@/modules/game-bot/profit-steering.service';
import {
  houseProfitConfigSchema,
  houseProfitUpdateSchema,
} from '@/modules/game-admin/house-profit.validation';
import { hasAdminPermission } from '@/modules/admin/admin.permissions';

const { id: _id, game_code: _code, ...defaults } = DEFAULT_HOUSE_PROFIT_CONFIG;

describe('house profit config validation', () => {
  it('accepts the built-in defaults', () => {
    expect(houseProfitConfigSchema.safeParse(defaults).success).toBe(true);
  });

  it('rejects a daily loss limit of 0 and out-of-range percentages', () => {
    const result = houseProfitConfigSchema.safeParse({
      ...defaults,
      max_daily_loss_coins: '0',
      give_back_lost_pct: 120,
    });
    expect(result.success).toBe(false);
    const paths = result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
    expect(paths).toContain('max_daily_loss_coins');
    expect(paths).toContain('give_back_lost_pct');
  });

  it('requires house % + player RTP % to equal 100', () => {
    const result = houseProfitConfigSchema.safeParse({ ...defaults, target_house_profit_pct: 70, target_player_rtp_pct: 40 });
    expect(result.success).toBe(false);
  });

  it('requires the RTP floor not to exceed the ceiling', () => {
    const result = houseProfitConfigSchema.safeParse({ ...defaults, rtp_floor_pct: 70, rtp_ceiling_pct: 50 });
    expect(result.success).toBe(false);
  });

  it('rejects unknown fields, unknown games and requests without a reason', () => {
    expect(houseProfitConfigSchema.safeParse({ ...defaults, surprise: 1 }).success).toBe(false);
    expect(
      houseProfitUpdateSchema.safeParse({ params: { game_code: 'poker' }, body: { config: { give_back_lost_pct: 5 }, reason: 'tune' } }).success,
    ).toBe(false);
    expect(
      houseProfitUpdateSchema.safeParse({ params: { game_code: 'greedy' }, body: { config: { give_back_lost_pct: 5 } } }).success,
    ).toBe(false);
    expect(
      houseProfitUpdateSchema.safeParse({ params: { game_code: 'greedy' }, body: { config: { give_back_lost_pct: 5 }, reason: 'tune give back' } }).success,
    ).toBe(true);
  });
});

describe('house profit permission', () => {
  it('is held by super admins and game operators, not by finance or support', () => {
    expect(hasAdminPermission('dev_super_admin', 'house_profit.manage')).toBe(true);
    expect(hasAdminPermission('super_admin', 'house_profit.manage')).toBe(true);
    expect(hasAdminPermission('game_operator', 'house_profit.manage')).toBe(true);
    expect(hasAdminPermission('finance_operator', 'house_profit.manage')).toBe(false);
    expect(hasAdminPermission('support', 'house_profit.manage')).toBe(false);
  });
});

describe('bot policy validation', () => {
  it('accepts built-in defaults and rejects min bots above max bots', async () => {
    const { DEFAULT_BOT_POLICY, botPolicyCode } = await import('@/modules/game-bot/bot-policy');
    const { botPolicySchema } = await import('@/modules/game-admin/bot-policy-admin.validation');
    expect(botPolicySchema.safeParse(DEFAULT_BOT_POLICY).success).toBe(true);
    expect(botPolicySchema.safeParse({ ...DEFAULT_BOT_POLICY, min_bots_per_round: 9, max_bots_per_round: 3 }).success).toBe(false);
    expect(botPolicySchema.safeParse({ ...DEFAULT_BOT_POLICY, high_jackpot_allow_rate: 2 }).success).toBe(false);
    expect(botPolicyCode('GREEDY_CLASSIC')).toBe('greedy-classic');
    expect(botPolicyCode('LUCKY_77')).toBe('lucky-77');
  });
});

describe('player risk reset validation', () => {
  it('requires a reason and at least one reset flag', async () => {
    const { playerRiskResetSchema } = await import('@/modules/game-admin/player-risk-admin');
    const params = { user_id: 'user-1' };
    expect(playerRiskResetSchema.safeParse({ params, body: { reason: 'support ticket' } }).success).toBe(false);
    expect(playerRiskResetSchema.safeParse({ params, body: { reset_cooling: true } }).success).toBe(false);
    expect(playerRiskResetSchema.safeParse({ params, body: { reset_cooling: true, reason: 'support ticket' } }).success).toBe(true);
  });
});
