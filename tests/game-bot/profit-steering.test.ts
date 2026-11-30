import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import {
  evaluateHouseProfitSteering,
  DEFAULT_HOUSE_PROFIT_CONFIG,
  getTodayDateString,
} from '@/modules/game-bot/profit-steering.service';
import type { BiasedOption, BiasedBetStake } from '@/modules/game-bot/biased-outcome';
import prisma from '@/lib/prisma';

describe('Profit Steering Engine (60:40 Company vs Player)', () => {
  // Never touch a real database: every query the engine makes is stubbed
  // with an empty result, and individual tests override what they need.
  beforeEach(() => {
    vi.spyOn(prisma.gameHouseProfitConfig, 'findFirst').mockResolvedValue(null as any);
    vi.spyOn(prisma.dailyGameHouseStat, 'findMany').mockResolvedValue([] as any);
    vi.spyOn(prisma.gamePlayerRiskState, 'findMany').mockResolvedValue([] as any);
    vi.spyOn(prisma.dailyPlayerGameStat, 'findMany').mockResolvedValue([] as any);
    vi.spyOn(prisma.dailyPlayerGameStat, 'groupBy').mockResolvedValue([] as any);
    vi.spyOn(prisma.houseOutcomePlanDailyStat, 'findMany').mockResolvedValue([] as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const options: BiasedOption[] = [
    { id: 'opt_apple', probability_weight: 100n, payout_numerator: 2n, payout_denominator: 1n },
    { id: 'opt_banana', probability_weight: 100n, payout_numerator: 5n, payout_denominator: 1n },
    { id: 'opt_jackpot', probability_weight: 10n, payout_numerator: 25n, payout_denominator: 1n },
    { id: 'opt_empty', probability_weight: 100n, payout_numerator: 2n, payout_denominator: 1n },
  ];

  it('enforces 60% company profit / 40% player RTP on standard rounds', async () => {
    const bets: BiasedBetStake[] = [
      { user_id: 'human_1', option_id: 'opt_apple', amount: 5000n, is_bot: false },
      { user_id: 'human_2', option_id: 'opt_banana', amount: 5000n, is_bot: false },
      { user_id: 'bot_1', option_id: 'opt_empty', amount: 10000n, is_bot: true },
    ];

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets,
    });

    expect(decision.mode).toBe('TARGET_60_40_ENFORCED');
    expect(decision.target_human_win_rate).toBeGreaterThanOrEqual(0.20);
    expect(decision.target_human_win_rate).toBeLessThanOrEqual(0.60);
    expect(decision.allowed_option_ids).toContain('opt_apple');
    expect(decision.allowed_option_ids).toContain('opt_banana');
    expect(decision.allowed_option_ids).toContain('opt_empty');
  });

  it('triggers GIVE_BACK_BOOST when players are net losers', async () => {
    vi.spyOn(prisma.gamePlayerRiskState, 'findMany').mockResolvedValueOnce([
      {
        user_id: 'losing_human',
        cooling_remaining: 0,
        win_streak: 0,
        jackpot_cooldown_remaining: 0,
        lifetime_wagered: 100_000n,
        lifetime_payout: 20_000n,
        lifetime_net_profit: -80_000n, // Net loser!
        rolling_8d_wagered: 100_000n,
        rolling_8d_payout: 20_000n,
        rolling_8d_net_profit: -80_000n,
        created_at: new Date(),
        updated_at: new Date(),
      } as any,
    ]);

    const bets: BiasedBetStake[] = [
      { user_id: 'losing_human', option_id: 'opt_apple', amount: 1000n, is_bot: false },
    ];

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets,
    });

    expect(decision.mode).toBe('GIVE_BACK_BOOST');
    // Boosted RTP = 40% base + 10% give-back = 50%. Win rate = RTP / multiplier,
    // and apple pays 2x, so the player should win ~25% of rounds.
    expect(decision.target_human_win_rate).toBeCloseTo(0.25, 5);
    expect(decision.allowed_option_ids).toContain('opt_apple');
  });

  it('triggers CIRCUIT_BREAKER_EMERGENCY when daily loss limit is hit', async () => {
    const today = getTodayDateString();

    // Today's stat (single-date query) shows a loss exceeding the 3M cap.
    vi.spyOn(prisma.dailyGameHouseStat, 'findMany').mockImplementation((async (args: any) => {
      const dates: string[] = args?.where?.stat_date?.in ?? [];
      if (dates.length !== 1) return [];
      return [{
        id: 'stat_1',
        game_code: 'greedy',
        stat_date: today,
        total_wagered: 1_000_000n,
        total_paid_out: 4_500_000n,
        house_profit: -3_500_000n, // Loss = 3.5M > 3M cap
        house_kept_pct: -350,
        total_bets: 100,
        total_players: 5,
        created_at: new Date(),
        updated_at: new Date(),
      }];
    }) as any);

    const bets: BiasedBetStake[] = [
      { user_id: 'human_1', option_id: 'opt_apple', amount: 1000n, is_bot: false },
    ];

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets,
    });

    expect(decision.mode).toBe('CIRCUIT_BREAKER_EMERGENCY');
    expect(decision.max_allowed_human_payout).toBe(0n);
    // Only options where human receives 0 payout are allowed
    expect(decision.allowed_option_ids).toContain('opt_empty');
    expect(decision.allowed_option_ids).not.toContain('opt_apple');
  });

  it('blocks users with lifetime net profit from winning (Anti-Profit Exit Engine)', async () => {
    // User has won more than they wagered
    vi.spyOn(prisma.gamePlayerRiskState, 'findMany').mockResolvedValueOnce([
      {
        user_id: 'lucky_human',
        cooling_remaining: 0,
        win_streak: 2,
        jackpot_cooldown_remaining: 0,
        lifetime_wagered: 50_000n,
        lifetime_payout: 100_000n,
        lifetime_net_profit: 50_000n, // Net profit!
        rolling_8d_wagered: 50_000n,
        rolling_8d_payout: 100_000n,
        rolling_8d_net_profit: 50_000n,
        created_at: new Date(),
        updated_at: new Date(),
      } as any,
    ]);

    const bets: BiasedBetStake[] = [
      { user_id: 'lucky_human', option_id: 'opt_apple', amount: 5000n, is_bot: false },
      { user_id: 'bot_1', option_id: 'opt_empty', amount: 5000n, is_bot: true },
    ];

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets,
    });

    expect(decision.mode).toBe('ANTI_PROFIT_EXIT_BLOCKED');
    // The option chosen by lucky_human must NOT be allowed to win
    expect(decision.allowed_option_ids).not.toContain('opt_apple');
    expect(decision.allowed_option_ids).toContain('opt_empty');
  });

  it('triggers WEEKLY_GUARANTEE_RECOVERY when weekly margin falls below 55%', async () => {
    const today = getTodayDateString();

    // Weekly (7-date) query shows a low margin: 35% kept instead of >= 55%.
    vi.spyOn(prisma.dailyGameHouseStat, 'findMany').mockImplementation((async (args: any) => {
      const dates: string[] = args?.where?.stat_date?.in ?? [];
      if (dates.length !== 7) return [];
      return [{
        id: 'stat_week',
        game_code: 'greedy',
        stat_date: today,
        total_wagered: 10_000_000n,
        total_paid_out: 6_500_000n,
        house_profit: 3_500_000n,
        house_kept_pct: 35.0,
        total_bets: 500,
        total_players: 10,
        created_at: new Date(),
        updated_at: new Date(),
      }];
    }) as any);

    const bets: BiasedBetStake[] = [
      { user_id: 'human_1', option_id: 'opt_apple', amount: 10_000n, is_bot: false },
    ];

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets,
    });

    expect(decision.mode).toBe('WEEKLY_GUARANTEE_RECOVERY');
    expect(decision.max_allowed_human_payout).toBe(2000n); // 20% max payout to recover weekly 60%
    expect(decision.allowed_option_ids).not.toContain('opt_apple'); // apple pays 20,000 > 2,000
    expect(decision.allowed_option_ids).toContain('opt_empty');
  });

  it('leaves plan rounds out of the weekly guarantee, but not out of the daily loss limit', async () => {
    const row = (total_wagered: bigint, total_paid_out: bigint) => [{ total_wagered, total_paid_out, total_bets: 1, total_players: 1 }];
    const bets: BiasedBetStake[] = [{ user_id: 'human_1', option_id: 'opt_apple', amount: 1000n, is_bot: false }];
    const decide = () => evaluateHouseProfitSteering({ game_code: 'greedy', options, bets });

    // Week: 1M normal at 60% kept, plus 1M of planned loss at 130% return.
    const house = vi.spyOn(prisma.dailyGameHouseStat, 'findMany');
    const plan = vi.spyOn(prisma.houseOutcomePlanDailyStat, 'findMany');
    house.mockImplementation((async (args: any) => (args.where.stat_date.in.length === 7 ? row(2_000_000n, 1_700_000n) : [])) as any);
    expect((await decide()).mode).toBe('WEEKLY_GUARANTEE_RECOVERY');
    plan.mockImplementation((async (args: any) => (args.where.stat_date.in.length === 7 ? row(1_000_000n, 1_300_000n) : [])) as any);
    expect((await decide()).mode).toBe('TARGET_60_40_ENFORCED');

    // Today's whole loss came from the plan: the daily limit still stops it.
    house.mockImplementation((async (args: any) => (args.where.stat_date.in.length === 1 ? row(1_000_000n, 4_500_000n) : [])) as any);
    plan.mockImplementation((async (args: any) => (args.where.stat_date.in.length === 1 ? row(1_000_000n, 4_500_000n) : [])) as any);
    expect((await decide()).mode).toBe('CIRCUIT_BREAKER_EMERGENCY');
  });

  it('does not trip the circuit breaker when the daily loss limit is 0 (unset)', async () => {
    vi.spyOn(prisma.gameHouseProfitConfig, 'findFirst').mockResolvedValueOnce({
      ...DEFAULT_HOUSE_PROFIT_CONFIG,
      id: 'cfg_zero',
      game_code: 'greedy',
      max_daily_loss_coins: 0n,
      created_at: new Date(),
      updated_at: new Date(),
    } as any);

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets: [{ user_id: 'human_1', option_id: 'opt_apple', amount: 1000n, is_bot: false }],
    });

    expect(decision.mode).not.toBe('CIRCUIT_BREAKER_EMERGENCY');
  });

  it('does not trip the circuit breaker at the start of a day with zero profit', async () => {
    vi.spyOn(prisma.dailyGameHouseStat, 'findMany').mockResolvedValue([] as any);

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets: [{ user_id: 'human_1', option_id: 'opt_apple', amount: 1000n, is_bot: false }],
    });

    expect(decision.mode).not.toBe('CIRCUIT_BREAKER_EMERGENCY');
  });

  const mockConfig = (overrides: Record<string, unknown>) =>
    vi.spyOn(prisma.gameHouseProfitConfig, 'findFirst').mockResolvedValue({
      ...DEFAULT_HOUSE_PROFIT_CONFIG,
      id: 'cfg_test',
      game_code: 'greedy',
      created_at: new Date(),
      updated_at: new Date(),
      ...overrides,
    } as any);

  const profitableUserState = () =>
    vi.spyOn(prisma.gamePlayerRiskState, 'findMany').mockResolvedValue([
      {
        user_id: 'lucky_human',
        cooling_remaining: 0,
        win_streak: 0,
        jackpot_cooldown_remaining: 0,
        lifetime_wagered: 50_000n,
        lifetime_payout: 100_000n,
        lifetime_net_profit: 50_000n,
        rolling_8d_wagered: 0n,
        rolling_8d_payout: 0n,
        rolling_8d_net_profit: 0n,
        created_at: new Date(),
        updated_at: new Date(),
      } as any,
    ]);

  it('skips the anti-profit block when the admin turns it off', async () => {
    mockConfig({ anti_profit_exit_enabled: false });
    profitableUserState();

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets: [{ user_id: 'lucky_human', option_id: 'opt_apple', amount: 5000n, is_bot: false }],
    });

    expect(decision.mode).not.toBe('ANTI_PROFIT_EXIT_BLOCKED');
    expect(decision.allowed_option_ids).toContain('opt_apple');
  });

  it('uses the configured round payout cap and reports big_wins_mode', async () => {
    mockConfig({ round_payout_cap_pct_of_daily_loss: 1, big_wins_mode: 'careful' });

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets: [{ user_id: 'human_1', option_id: 'opt_apple', amount: 1000n, is_bot: false }],
    });

    // 1% of the default 3,000,000 daily loss limit.
    expect(decision.max_allowed_human_payout).toBe(30_000n);
    expect(decision.big_wins_mode).toBe('careful');
  });

  it('keeps normal-mode RTP inside the configured floor and ceiling', async () => {
    mockConfig({ rtp_floor_pct: 30, rtp_ceiling_pct: 30, target_player_rtp_pct: 40 });

    const decision = await evaluateHouseProfitSteering({
      game_code: 'greedy',
      options,
      bets: [{ user_id: 'human_1', option_id: 'opt_apple', amount: 1000n, is_bot: false }],
    });

    expect(decision.mode).toBe('TARGET_60_40_ENFORCED');
    // RTP pinned to 30%, apple pays 2x => 15% win rate.
    expect(decision.target_human_win_rate).toBeCloseTo(0.15, 5);
  });
});

describe('percentOfCoins', () => {
  it('computes percentages of coin amounts and treats 0 as none', async () => {
    const { percentOfCoins } = await import('@/modules/game-bot/profit-steering.service');
    expect(percentOfCoins(3_000_000n, 10)).toBe(300_000n);
    expect(percentOfCoins(1000n, 12.5)).toBe(125n);
    expect(percentOfCoins(1000n, 0)).toBe(0n);
    expect(percentOfCoins(0n, 50)).toBe(0n);
  });
});
