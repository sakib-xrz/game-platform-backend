import { describe, expect, it } from 'vitest';
import type { BiasedBetStake, BiasedOption } from '@/modules/game-bot/biased-outcome';
import { FAIR_MAX_CORRECTION, pickFairWinner, rtpPctToBps } from '@/modules/game-bot/fair-outcome';
import { DEFAULT_HOUSE_PROFIT_CONFIG } from '@/modules/game-bot/profit-steering.service';
import { houseProfitConfigSchema } from '@/modules/game-admin/house-profit.validation';

/** Deterministic random source so the simulations are repeatable. */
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

// Live option tables (2026-12-05).
const GREEDY = [
  option('TOMATO', 5, 90), option('CARROT', 5, 90), option('CORN', 5, 90), option('CABBAGE', 5, 90),
  option('HOT_DOG', 10, 45), option('KEBAB', 15, 30), option('HAM', 25, 18), option('STEAK', 45, 10),
];
const LUCKY_77 = [option('APPLE', 2, 4), option('WATERMELON', 2, 4), option('SEVENTY_SEVEN', 8, 1)];
const TEEN_PATTI_285 = [option('A', 2.85, 1), option('B', 2.85, 1), option('C', 2.85, 1)];

const bet = (user_id: string, option_id: string, amount: number): BiasedBetStake => ({
  user_id, option_id, amount: BigInt(amount), is_bot: false,
});

type Sim = { per_user: Map<string, { stake: bigint; payout: bigint; rounds: number; wins: number }>; worst_day_loss: bigint; total: { stake: bigint; payout: bigint } };

/** Play `days` × `rounds_per_day` rounds; each day starts with fresh daily totals. */
const simulate = (input: {
  options: BiasedOption[];
  bets: BiasedBetStake[];
  rounds_per_day: number;
  days: number;
  max_daily_loss: bigint;
  round_cap?: bigint;
  rtp_pct?: number;
  seed?: number;
}): Sim => {
  const random = seeded(input.seed ?? 7);
  const per_user: Sim['per_user'] = new Map();
  const total = { stake: 0n, payout: 0n };
  let worst_day_loss = 0n;
  for (let day = 0; day < input.days; day += 1) {
    const today = { wagered: 0n, paid_out: 0n };
    for (let round = 0; round < input.rounds_per_day; round += 1) {
      const pick = pickFairWinner({
        options: input.options,
        bets: input.bets,
        target_rtp_bps: rtpPctToBps(input.rtp_pct ?? 95),
        today,
        limits: {
          budget_room: null,
          daily_room: input.max_daily_loss + today.wagered - today.paid_out,
          round_cap: input.round_cap ?? 0n,
        },
        random,
      });
      const winner = input.options.find((item) => item.id === pick.option_id)!;
      const round_user = new Map<string, { stake: bigint; payout: bigint }>();
      for (const item of input.bets) {
        const payout = item.option_id === winner.id ? (item.amount * winner.payout_numerator) / winner.payout_denominator : 0n;
        const current = round_user.get(item.user_id) ?? { stake: 0n, payout: 0n };
        current.stake += item.amount;
        current.payout += payout;
        round_user.set(item.user_id, current);
        today.wagered += item.amount;
        today.paid_out += payout;
      }
      for (const [user_id, result] of round_user) {
        const current = per_user.get(user_id) ?? { stake: 0n, payout: 0n, rounds: 0, wins: 0 };
        current.stake += result.stake;
        current.payout += result.payout;
        current.rounds += 1;
        if (result.payout > result.stake) current.wins += 1;
        per_user.set(user_id, current);
      }
      const day_loss = today.paid_out - today.wagered;
      if (day_loss > worst_day_loss) worst_day_loss = day_loss;
    }
    total.stake += today.wagered;
    total.payout += today.paid_out;
  }
  return { per_user, worst_day_loss, total };
};

const rtp = (stake: bigint, payout: bigint) => Number((payout * 1_000_000n) / stake) / 10_000;

describe('fair outcome mode', () => {
  it('returns about 95% to a single Greedy player who bets on a 5x', () => {
    const sim = simulate({ options: GREEDY, bets: [bet('u1', 'TOMATO', 1_000)], rounds_per_day: 2_000, days: 10, max_daily_loss: 3_000_000n });
    expect(rtp(sim.total.stake, sim.total.payout)).toBeGreaterThan(93.5);
    expect(rtp(sim.total.stake, sim.total.payout)).toBeLessThan(96.5);
  });

  it('gives each of five players at one table about the same return, and everyone wins rounds', () => {
    const bets = [
      bet('u1', 'TOMATO', 1_000),
      bet('u2', 'CARROT', 2_000),
      bet('u3', 'HOT_DOG', 1_000),
      bet('u4', 'KEBAB', 500), bet('u4', 'CORN', 500),
      bet('u5', 'HAM', 1_000), bet('u5', 'STEAK', 1_000),
    ];
    const sim = simulate({ options: GREEDY, bets, rounds_per_day: 3_000, days: 10, max_daily_loss: 3_000_000n });
    expect(rtp(sim.total.stake, sim.total.payout)).toBeGreaterThan(93);
    expect(rtp(sim.total.stake, sim.total.payout)).toBeLessThan(97);
    for (const [user_id, result] of sim.per_user) {
      // Per-player return stays near the target, jackpot bettors included.
      expect(rtp(result.stake, result.payout), user_id).toBeGreaterThan(80);
      expect(rtp(result.stake, result.payout), user_id).toBeLessThan(110);
      expect(result.wins, user_id).toBeGreaterThan(0);
    }
  });

  it('lets 25x and 45x pay out at close to their natural rate', () => {
    const sim = simulate({ options: GREEDY, bets: [bet('u1', 'STEAK', 100)], rounds_per_day: 5_000, days: 4, max_daily_loss: 3_000_000n });
    const wins = sim.per_user.get('u1')!.wins;
    // Natural hit rate 10/463 = 2.16% → ~432 of 20,000; tilted to 95% RTP → ~422.
    expect(wins).toBeGreaterThan(330);
    expect(wins).toBeLessThan(520);
  });

  it('keeps Lucky 77 (natural 88.9%) and Teen Patti 2.85x near 95%', () => {
    const l77 = simulate({ options: LUCKY_77, bets: [bet('u1', 'APPLE', 1_000)], rounds_per_day: 2_000, days: 10, max_daily_loss: 3_000_000n });
    expect(rtp(l77.total.stake, l77.total.payout)).toBeGreaterThan(93);
    expect(rtp(l77.total.stake, l77.total.payout)).toBeLessThan(97);
    const tp = simulate({ options: TEEN_PATTI_285, bets: [bet('u1', 'A', 1_000), bet('u2', 'B', 3_000)], rounds_per_day: 2_000, days: 10, max_daily_loss: 3_000_000n });
    expect(rtp(tp.total.stake, tp.total.payout)).toBeGreaterThan(93);
    expect(rtp(tp.total.stake, tp.total.payout)).toBeLessThan(97);
  });

  it('never lets the company lose more than the daily limit in a day', () => {
    // Huge bets on jackpots against a small limit.
    const bets = [bet('u1', 'STEAK', 50_000), bet('u2', 'HAM', 50_000), bet('u3', 'KEBAB', 50_000)];
    const sim = simulate({ options: GREEDY, bets, rounds_per_day: 300, days: 20, max_daily_loss: 1_000_000n, seed: 3 });
    expect(sim.worst_day_loss).toBeLessThanOrEqual(1_000_000n);
  });

  it('never pays real players more than the round cap when a cheaper option exists', () => {
    const random = seeded(11);
    for (let i = 0; i < 2_000; i += 1) {
      const pick = pickFairWinner({
        options: GREEDY,
        bets: [bet('u1', 'STEAK', 10_000), bet('u1', 'TOMATO', 1_000)],
        target_rtp_bps: 9_500,
        today: { wagered: 0n, paid_out: 0n },
        limits: { budget_room: null, daily_room: 10_000_000n, round_cap: 300_000n },
        random,
      });
      expect(pick.payout).toBeLessThanOrEqual(300_000n);
    }
  });

  it('corrects for an unusual day by at most 10 points', () => {
    const generous_day = pickFairWinner({
      options: GREEDY,
      bets: [bet('u1', 'TOMATO', 1_000)],
      target_rtp_bps: 9_500,
      today: { wagered: 1_000_000n, paid_out: 2_000_000n },
      limits: { budget_room: null, daily_room: 10_000_000n, round_cap: 0n },
      random: seeded(1),
    });
    expect(generous_day.target_rtp).toBeCloseTo(0.95 - FAIR_MAX_CORRECTION, 6);
    const stingy_day = pickFairWinner({
      options: GREEDY,
      bets: [bet('u1', 'TOMATO', 1_000)],
      target_rtp_bps: 9_500,
      today: { wagered: 2_000_000n, paid_out: 0n },
      limits: { budget_room: null, daily_room: 10_000_000n, round_cap: 0n },
      random: seeded(1),
    });
    expect(stingy_day.target_rtp).toBeCloseTo(0.95 + FAIR_MAX_CORRECTION, 6);
  });

  it('leaves a good share of regular players ahead after a week', () => {
    // 60 players, 300 bets each over a week, mixed 5x–45x picks, at separate tables.
    const picks = ['TOMATO', 'CARROT', 'CORN', 'HOT_DOG', 'KEBAB', 'HAM'];
    let ahead = 0;
    for (let player = 0; player < 60; player += 1) {
      const sim = simulate({
        options: GREEDY,
        bets: [bet(`p${player}`, picks[player % picks.length]!, 1_000)],
        rounds_per_day: 43,
        days: 7,
        max_daily_loss: 3_000_000n,
        seed: 100 + player,
      });
      const result = sim.per_user.get(`p${player}`)!;
      if (result.payout > result.stake) ahead += 1;
    }
    expect(ahead).toBeGreaterThanOrEqual(12); // at least 20% of players ahead
  });
});

describe('fair mode settings', () => {
  const { id: _id, game_code: _code, ...defaults } = DEFAULT_HOUSE_PROFIT_CONFIG;

  it('accepts 95% RTP in fair mode even though steered-only limits are lower', () => {
    const result = houseProfitConfigSchema.safeParse({
      ...defaults, outcome_mode: 'fair', target_player_rtp_pct: 95, target_house_profit_pct: 5,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a fair-mode RTP below 50%', () => {
    const result = houseProfitConfigSchema.safeParse({ ...defaults, outcome_mode: 'fair' });
    expect(result.success).toBe(false);
  });

  it('still checks the steered-mode rules in steered mode', () => {
    const result = houseProfitConfigSchema.safeParse({
      ...defaults, outcome_mode: 'steered', target_player_rtp_pct: 95, target_house_profit_pct: 5,
    });
    expect(result.success).toBe(false);
  });
});
