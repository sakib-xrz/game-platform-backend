import { describe, expect, it } from 'vitest';
import type { BiasedBetStake, BiasedOption } from '@/modules/game-bot/biased-outcome';
import { pickFairWinner } from '@/modules/game-bot/fair-outcome';
import {
  DEFAULT_HOUSE_BALANCE_CONFIG,
  WIN_STYLE_SHAPE,
  balanceRtpBps,
  balanceRtpPct,
  dailyMarginRtp,
  globalLossRoom,
  monthOf,
  pacedRtp,
  remainingMonthDays,
  remainingTargetDays,
  worstCaseSingleWin,
} from '@/modules/game-bot/house-balance';
import { humanPayouts, tiltedChances } from '@/modules/game-bot/outcome-plan-picker';
import { businessDayFractionDone } from '@/modules/game-bot/house-balance.service';
import { houseBalanceConfigSchema } from '@/modules/game-admin/house-balance.validation';

const seeded = (seed: number) => {
  let state = BigInt(seed);
  return (below: bigint) => {
    state = (state * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
    return { value: (state >> 11n) % below, entropy_digest: 'test' };
  };
};

const option = (id: string, mult: number, weight: number): BiasedOption => ({
  id,
  probability_weight: BigInt(weight),
  payout_numerator: BigInt(Math.round(mult * 100)),
  payout_denominator: 100n,
});

const GREEDY = [
  option('TOMATO', 5, 90), option('CARROT', 5, 90), option('CORN', 5, 90), option('CABBAGE', 5, 90),
  option('HOT_DOG', 10, 45), option('KEBAB', 15, 30), option('HAM', 25, 18), option('STEAK', 45, 10),
];

const bet = (user_id: string, option_id: string, amount: number): BiasedBetStake => ({
  user_id, option_id, amount: BigInt(amount), is_bot: false,
});

const basePacing = {
  target: 1_500_000n,
  month_profit: 0n,
  month_wagered: 0n,
  avg_daily_wager: 2_700_000n,
  remaining_days: 30,
  days_elapsed: 0,
  days_in_month: 30,
  rtp_min_pct: 90,
  rtp_max_pct: 100,
};

describe('balance pacing', () => {
  it('asks for the house edge that fills the monthly target by the 20th', () => {
    // 15 lakh over 20 target days × 27 lakh/day = 54M → 2.78% edge (97.22% RTP).
    const pacing = pacedRtp(basePacing);
    expect(pacing.rtp_pct).toBeCloseTo(97.22, 1);
    expect(pacing.target_days).toBe(20);
    expect(pacing.remaining_target_days).toBe(20);
    expect(pacing.target_reached).toBe(false);
  });

  it('pays more back when ahead of the 20-day pace, less when behind, inside bounds', () => {
    // Day 10 of 20-day target window: pace_profit = 7.5 lakh.
    const ahead = pacedRtp({ ...basePacing, month_profit: 1_200_000n, days_elapsed: 10, remaining_days: 20 });
    const behind = pacedRtp({ ...basePacing, month_profit: -500_000n, days_elapsed: 10, remaining_days: 20 });
    expect(ahead.rtp_pct).toBeGreaterThan(98.5);
    expect(ahead.ahead_by).toBe(450_000n);
    expect(behind.rtp_pct).toBeLessThan(95);
    expect(behind.rtp_pct).toBeGreaterThanOrEqual(90);
    const very_behind = pacedRtp({ ...basePacing, month_profit: -5_000_000n, days_elapsed: 25, remaining_days: 5 });
    expect(very_behind.rtp_pct).toBe(90);
  });

  it('preserves the target after reaching it even when rtp_max_pct > 100', () => {
    const at_target = pacedRtp({ ...basePacing, rtp_max_pct: 110, month_profit: 1_500_000n, days_elapsed: 20, remaining_days: 10 });
    expect(at_target.target_reached).toBe(true);
    expect(at_target.rtp_pct).toBe(100);

    const capped_100 = pacedRtp({ ...basePacing, month_profit: 1_600_000n, days_elapsed: 12, remaining_days: 18 });
    expect(capped_100.target_reached).toBe(true);
    expect(capped_100.rtp_pct).toBe(100);
  });

  it('falls back to the month rate within the 20-day target window when there is no history', () => {
    const pacing = pacedRtp({ ...basePacing, avg_daily_wager: 0n, month_wagered: 5_000_000n, days_elapsed: 2, remaining_days: 28 });
    // 2.5M/day × 18 remaining days until day 20 = 45M.
    expect(pacing.expected_remaining_wager).toBe(45_000_000n);
  });

  it('uses the manual override when set', () => {
    const pacing = pacedRtp(basePacing);
    expect(balanceRtpPct({ ...DEFAULT_HOUSE_BALANCE_CONFIG, rtp_override_pct: 97 }, pacing, 95)).toBe(97);
    expect(balanceRtpPct(DEFAULT_HOUSE_BALANCE_CONFIG, pacing, 95)).toBe(pacing.rtp_pct);
    expect(balanceRtpBps(103)).toBe(10_300);
    expect(balanceRtpBps(200)).toBe(13_000);
  });
});

describe('dates', () => {
  it('knows the month and the 20th deadline window', () => {
    expect(monthOf('2026-12-05')).toEqual({ month_start: '2026-12-01', days_in_month: 31, day_of_month: 5 });
    expect(monthOf('2027-02-10').days_in_month).toBe(28);
    expect(remainingMonthDays('2026-12-31', 0.5)).toBe(0.5);
    expect(remainingTargetDays('2026-12-01', 0, 20)).toBe(20);
    expect(remainingTargetDays('2026-12-20', 0.5, 20)).toBe(0.5);
    expect(remainingTargetDays('2026-12-24', 0.5, 20)).toBe(0);
  });

  it('measures the business day in Dhaka', () => {
    // 18:00 UTC = Dhaka midnight.
    expect(businessDayFractionDone(new Date('2026-12-05T18:00:00Z'), 'Asia/Dhaka')).toBe(0);
    expect(businessDayFractionDone(new Date('2026-12-06T06:00:00Z'), 'Asia/Dhaka')).toBe(0.5);
  });
});

describe('global loss room', () => {
  it('is the tighter of the daily limit and the month floor, after pending rounds', () => {
    expect(globalLossRoom({ global_daily_loss_limit: 500_000n, today_profit: 100_000n, month_profit: 2_000_000n, month_floor: 0n, pending: 0n })).toBe(600_000n);
    expect(globalLossRoom({ global_daily_loss_limit: 500_000n, today_profit: 100_000n, month_profit: 200_000n, month_floor: 0n, pending: 50_000n })).toBe(150_000n);
    expect(globalLossRoom({ global_daily_loss_limit: 500_000n, today_profit: -600_000n, month_profit: 2_000_000n, month_floor: 0n, pending: 0n })).toBe(0n);
  });
});

describe('worst case single win', () => {
  it('is the round bet limit on the best multiplier', () => {
    expect(worstCaseSingleWin([
      { max_round_bet: 10_000n, payout_numerator: 5n, payout_denominator: 1n },
      { max_round_bet: 10_000n, payout_numerator: 45n, payout_denominator: 1n },
    ])).toEqual({ payout: 450_000n, net_win: 440_000n });
  });
});

describe('win style', () => {
  const bets = [bet('a', 'TOMATO', 100), bet('a', 'CARROT', 100), bet('b', 'CORN', 200), bet('c', 'HOT_DOG', 100), bet('d', 'STEAK', 50), bet('e', 'KEBAB', 50)];
  const { stake, payouts } = humanPayouts(GREEDY, bets);
  const spread = (shape: number) => {
    const { chances } = tiltedChances(payouts, stake, 0.95, shape);
    const ratios = payouts.map((p) => Number(p.payout) / Number(stake));
    const mean = chances.reduce((sum, c, i) => sum + c * ratios[i]!, 0);
    const sd = Math.sqrt(chances.reduce((sum, c, i) => sum + c * (ratios[i]! - mean) ** 2, 0));
    return { mean, sd };
  };

  it('keeps the same RTP and changes only how spread out wins are', () => {
    const small = spread(WIN_STYLE_SHAPE.frequent_small);
    const plain = spread(WIN_STYLE_SHAPE.balanced);
    const big = spread(WIN_STYLE_SHAPE.rare_big);
    for (const s of [small, plain, big]) expect(s.mean).toBeCloseTo(0.95, 6);
    expect(small.sd).toBeLessThan(plain.sd);
    expect(big.sd).toBeGreaterThan(plain.sd);
  });
});

describe('a simulated month', () => {
  it('fills the profit target by day 20 and preserves it when play drops on days 21–30', () => {
    const random = seeded(11);
    const config = { ...DEFAULT_HOUSE_BALANCE_CONFIG, enabled: true, pacing_mode: 'monthly_target' as const, rtp_max_pct: 110 };
    const days = 30;
    // A whale and a crowd of small players, ~2.7M a day on days 1–20, dropping 70% on days 21–30.
    const table = [
      bet('whale', 'STEAK', 2_000), bet('whale', 'HAM', 1_000), bet('whale', 'TOMATO', 500),
      ...Array.from({ length: 12 }, (_, i) => bet(`p${i}`, GREEDY[i % GREEDY.length]!.id, 60)),
    ];
    let month_profit = 0n;
    let month_wagered = 0n;
    let profit_at_day_20 = 0n;
    for (let day = 0; day < days; day += 1) {
      const rounds_today = day < 20 ? 640 : 180; // sharp drop in user play after the 20th
      let today_profit = 0n;
      const today = { wagered: 0n, paid_out: 0n };
      const pacing = pacedRtp({
        target: config.monthly_profit_target_coins,
        target_day: config.monthly_target_day,
        month_profit,
        month_wagered,
        avg_daily_wager: 2_700_000n,
        remaining_days: days - day,
        days_elapsed: day,
        days_in_month: days,
        rtp_min_pct: config.rtp_min_pct,
        rtp_max_pct: config.rtp_max_pct,
      });
      for (let round = 0; round < rounds_today; round += 1) {
        const room = globalLossRoom({
          global_daily_loss_limit: config.global_daily_loss_limit_coins,
          today_profit,
          month_profit: month_profit + today_profit,
          month_floor: config.month_floor_coins,
          pending: 0n,
        });
        const pick = pickFairWinner({
          options: GREEDY,
          bets: table,
          target_rtp_bps: balanceRtpBps(pacing.rtp_pct),
          today,
          limits: { budget_room: null, daily_room: room, round_cap: 300_000n },
          shape: WIN_STYLE_SHAPE[config.win_style],
          random,
        });
        const stake = table.reduce((sum, b) => sum + b.amount, 0n);
        today.wagered += stake;
        today.paid_out += pick.payout;
        today_profit += stake - pick.payout;
      }
      month_profit += today_profit;
      month_wagered += today.wagered;
      if (day === 19) profit_at_day_20 = month_profit;
      expect(today_profit).toBeGreaterThanOrEqual(-config.global_daily_loss_limit_coins);
      expect(month_profit).toBeGreaterThanOrEqual(config.month_floor_coins);
    }
    // Reaches ~15 lakh by day 20, and holds onto it through day 30 even with rtp_max_pct = 110.
    expect(Number(profit_at_day_20)).toBeGreaterThan(900_000);
    expect(Number(month_profit)).toBeGreaterThan(1_000_000);
    expect(Number(month_profit)).toBeLessThan(2_500_000);
  });
});

describe('admin validation', () => {
  it('accepts the defaults and rejects bad bounds', () => {
    expect(houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG })).toBeTruthy();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, rtp_min_pct: 99, rtp_max_pct: 95 })).toThrow();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, rtp_max_pct: 140 })).toThrow();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, target_margin_pct: 25 })).toThrow();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, monthly_target_day: 0 })).toThrow();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, monthly_target_day: 32 })).toThrow();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, max_user_monthly_profit_coins: -1n })).toThrow();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, pacing_mode: "x" })).toThrow();
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, win_style: 'x' })).toThrow();
  });
});

describe('daily margin pacing', () => {
  const base = {
    margin_pct: 3,
    today_wagered: 0n,
    today_paid_out: 0n,
    avg_daily_wager: 2_700_000n,
    day_fraction_done: 0,
    rtp_min_pct: 90,
    rtp_max_pct: 110,
  };

  it('starts the day at 100 − margin', () => {
    expect(dailyMarginRtp(base).rtp_pct).toBe(97);
  });

  it('pays players more when the day has been too profitable for the company', () => {
    // Half way through, 13.5 lakh wagered and only 70% paid back: players are owed 3.6 lakh.
    const pacing = dailyMarginRtp({ ...base, day_fraction_done: 0.5, today_wagered: 1_350_000n, today_paid_out: 945_000n });
    expect(pacing.owed_to_players).toBe(364_500n);
    expect(pacing.rtp_pct).toBeGreaterThan(105);
    expect(pacing.rtp_pct).toBeLessThanOrEqual(110);
  });

  it('pays less when players are ahead today, never below the minimum', () => {
    const pacing = dailyMarginRtp({ ...base, day_fraction_done: 0.5, today_wagered: 1_350_000n, today_paid_out: 1_600_000n });
    expect(pacing.owed_to_players).toBeLessThan(0n);
    expect(pacing.rtp_pct).toBe(90);
  });

  it('uses today\'s own pace on a busy day, so a small shortfall is not over-corrected', () => {
    // 1.86 crore by 63% of the day against a usual 27 lakh a day.
    const pacing = dailyMarginRtp({ ...base, day_fraction_done: 0.635, today_wagered: 18_626_890n, today_paid_out: 17_904_885n });
    expect(pacing.owed_to_players).toBeGreaterThan(0n);
    expect(pacing.rtp_pct).toBeGreaterThan(97);
    expect(pacing.rtp_pct).toBeLessThan(100);
  });

  it('supports a negative margin: players get more than they bet on average', () => {
    expect(dailyMarginRtp({ ...base, margin_pct: -2 }).rtp_pct).toBe(102);
    const ahead = dailyMarginRtp({ ...base, margin_pct: -2, day_fraction_done: 0.5, today_wagered: 1_000_000n, today_paid_out: 1_100_000n });
    expect(ahead.rtp_pct).toBeLessThan(102);
    expect(houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, target_margin_pct: -2 }).target_margin_pct).toBe(-2);
    expect(() => houseBalanceConfigSchema.parse({ ...DEFAULT_HOUSE_BALANCE_CONFIG, target_margin_pct: -11 })).toThrow();
  });

  it('does not explode near midnight', () => {
    const pacing = dailyMarginRtp({ ...base, day_fraction_done: 0.999, today_wagered: 2_700_000n, today_paid_out: 2_600_000n });
    expect(Number.isFinite(pacing.raw_rtp_pct)).toBe(true);
    expect(pacing.rtp_pct).toBeLessThanOrEqual(110);
  });

  it('simulated days end close to a small company profit, never a big loss', () => {
    const random = seeded(5);
    const table = [
      bet('whale', 'STEAK', 2_000), bet('whale', 'HAM', 1_000), bet('whale', 'TOMATO', 500),
      ...Array.from({ length: 12 }, (_, i) => bet(`p${i}`, GREEDY[i % GREEDY.length]!.id, 60)),
    ];
    const stake = table.reduce((sum, b) => sum + b.amount, 0n);
    const rounds = 640;
    const results: Array<{ profit: bigint; wagered: bigint }> = [];
    for (let day = 0; day < 20; day += 1) {
      let wagered = 0n;
      let paid = 0n;
      for (let round = 0; round < rounds; round += 1) {
        const pacing = dailyMarginRtp({ ...base, avg_daily_wager: stake * BigInt(rounds), day_fraction_done: round / rounds, today_wagered: wagered, today_paid_out: paid });
        const room = globalLossRoom({ global_daily_loss_limit: 500_000n, today_profit: wagered - paid, month_profit: 10_000_000n, month_floor: 0n, pending: 0n });
        const pick = pickFairWinner({
          options: GREEDY,
          bets: table,
          target_rtp_bps: balanceRtpBps(pacing.rtp_pct),
          today: { wagered: 0n, paid_out: 0n },
          limits: { budget_room: null, daily_room: room, round_cap: 0n },
          random,
        });
        wagered += stake;
        paid += pick.payout;
      }
      results.push({ profit: wagered - paid, wagered });
    }
    const total_profit = results.reduce((sum, r) => sum + r.profit, 0n);
    const total_wagered = results.reduce((sum, r) => sum + r.wagered, 0n);
    const margin = Number(total_profit) / Number(total_wagered);
    // About 3% kept over 20 days (wins stay random day to day).
    expect(margin).toBeGreaterThan(0);
    expect(margin).toBeLessThan(0.08);
    // No day loses more than the global limit.
    for (const r of results) expect(r.profit).toBeGreaterThanOrEqual(-500_000n);
    // And it is not the old picture: most days are close to the margin, not hugely profitable.
    const big_profit_days = results.filter((r) => Number(r.profit) / Number(r.wagered) > 0.15).length;
    expect(big_profit_days).toBeLessThanOrEqual(3);
  });
});
