import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/modules/game-bot/bot-identity', () => ({
  resolveGameIdentitySync: (user_id: string) => ({ display_name: `Player ${user_id}`, avatar_url: null }),
}));

import {
  DAY_MS,
  PPB,
  addedRtpPct,
  allocateSpecialRoundPayouts,
  drawSpecialType,
  estimateRoundsPerDay,
  perRoundProbabilityPpb,
  rankSpecialTopWinners,
  specialWinnerToken,
  type WinningOptionPayout,
} from '@/modules/special-rounds/special-round.engine';
import { SPECIAL_ROUND_GAMES } from '@/modules/special-rounds/special-round.definitions';

// Live option codes and multipliers (Greedy and Monk Wheel, config v1).
const GREEDY = [
  { id: 'g-hotdog', code: 'HOT_DOG', mult: 10n },
  { id: 'g-kebab', code: 'KEBAB', mult: 15n },
  { id: 'g-ham', code: 'HAM', mult: 25n },
  { id: 'g-steak', code: 'STEAK', mult: 45n },
  { id: 'g-carrot', code: 'CARROT', mult: 5n },
  { id: 'g-corn', code: 'CORN', mult: 5n },
  { id: 'g-cabbage', code: 'CABBAGE', mult: 5n },
  { id: 'g-tomato', code: 'TOMATO', mult: 5n },
];
const MONK = [
  { id: 'm-banana', code: 'FALCON', mult: 50n },
  { id: 'm-coconut', code: 'TIGER', mult: 24n },
  { id: 'm-pineapple', code: 'PANDA', mult: 14n },
  { id: 'm-mango', code: 'LION', mult: 10n },
  { id: 'm-watermelon', code: 'SHARK', mult: 9n },
  { id: 'm-starfruit', code: 'DRAGON', mult: 7n },
  { id: 'm-berries', code: 'CROWN', mult: 5n },
  { id: 'm-gem', code: 'DIAMOND', mult: 3n },
];

const groupOf = (options: typeof GREEDY, codes: readonly string[]): WinningOptionPayout[] =>
  options
    .filter((option) => codes.includes(option.code))
    .map((option) => ({ option_id: option.id, payout_numerator: option.mult, payout_denominator: 1n }));

const defaults = (game: 'greedy' | 'greedy-classic', type: string) =>
  SPECIAL_ROUND_GAMES[game].types.find((item) => item.type === type)!.default_option_codes;

const SALAD = groupOf(GREEDY, defaults('greedy', 'SALAD'));
const PIZZA = groupOf(GREEDY, defaults('greedy', 'PIZZA'));
const FRUITS = groupOf(MONK, defaults('greedy-classic', 'FRUITS'));
const JACKPOT = groupOf(MONK, defaults('greedy-classic', 'JACKPOT'));

let betSeq = 0;
const bet = (option_version_id: string, amount: bigint, at = 1_000) => ({
  id: `bet-${(betSeq += 1)}`,
  option_version_id,
  amount,
  accepted_at: new Date(at),
});

/** Deterministic uniform rolls in [0, PPB) for reproducible simulations. */
const seededRolls = (seed: string) => {
  let counter = 0;
  return (): number => {
    for (;;) {
      const digest = createHash('sha256').update(`${seed}|${(counter += 1)}`).digest();
      const value = digest.readUInt32BE(0);
      // Rejection sampling keeps the roll exactly uniform below PPB.
      if (value < 4 * PPB) return value % PPB;
    }
  };
};

describe('default groups', () => {
  it('Greedy is split 4/4 and Monk Wheel 7/1, with default 1 per day', () => {
    expect(SALAD.map((item) => item.option_id).sort()).toEqual(['g-cabbage', 'g-carrot', 'g-corn', 'g-tomato']);
    expect(PIZZA.map((item) => item.option_id).sort()).toEqual(['g-ham', 'g-hotdog', 'g-kebab', 'g-steak']);
    expect(FRUITS).toHaveLength(7);
    expect(FRUITS.map((item) => item.option_id)).not.toContain('m-gem');
    expect(JACKPOT.map((item) => item.option_id)).toEqual(['m-gem']);
    expect(SPECIAL_ROUND_GAMES.greedy.types.map((item) => [item.type, item.side])).toEqual([['SALAD', 'left'], ['PIZZA', 'right']]);
    expect(SPECIAL_ROUND_GAMES['greedy-classic'].types.map((item) => [item.type, item.side])).toEqual([['FRUITS', 'left'], ['JACKPOT', 'right']]);
  });
});

describe('per-round probability and the single draw', () => {
  it('p = expected per day / rounds per day, fractional allowed, 0 = off', () => {
    expect(perRoundProbabilityPpb(1, 1350)).toBe(Math.round(PPB / 1350));
    expect(perRoundProbabilityPpb(0.5, 1000)).toBe(500_000);
    expect(perRoundProbabilityPpb(2.25, 2000)).toBe(1_125_000);
    expect(perRoundProbabilityPpb(0, 1350)).toBe(0);
    expect(perRoundProbabilityPpb(1, 0)).toBe(0);
  });

  it('partitions one roll: first type, second type, else normal (never two specials)', () => {
    const chances = [{ type: 'SALAD', probability_ppb: 100 }, { type: 'PIZZA', probability_ppb: 50 }];
    expect(drawSpecialType(chances, 0)).toBe('SALAD');
    expect(drawSpecialType(chances, 99)).toBe('SALAD');
    expect(drawSpecialType(chances, 100)).toBe('PIZZA');
    expect(drawSpecialType(chances, 149)).toBe('PIZZA');
    expect(drawSpecialType(chances, 150)).toBeNull();
    expect(drawSpecialType(chances, PPB - 1)).toBeNull();
    expect(drawSpecialType([{ type: 'SALAD', probability_ppb: 0 }, { type: 'PIZZA', probability_ppb: 10 }], 0)).toBe('PIZZA');
    expect(() => drawSpecialType(chances, PPB)).toThrow();
    expect(() => drawSpecialType([{ type: 'A', probability_ppb: PPB }, { type: 'B', probability_ppb: 1 }], 0)).toThrow();
  });
});

describe('rounds per day from the real round cycle', () => {
  it('uses the median gap, so a pause or outage does not distort it', () => {
    const starts: number[] = [];
    let at = 0;
    for (let index = 0; index < 100; index += 1) {
      at += index === 50 ? 3 * 60 * 60 * 1000 : 64_000; // one 3-hour pause
      starts.push(at);
    }
    const estimate = estimateRoundsPerDay(starts, 63_000, 20);
    expect(estimate.source).toBe('observed');
    expect(estimate.cycle_ms).toBe(64_000);
    expect(estimate.rounds_per_day).toBeCloseTo(DAY_MS / 64_000, 6);
  });

  it('falls back to the config phase durations with too little history', () => {
    const estimate = estimateRoundsPerDay([0, 40_000, 80_000], 39_000, 20);
    expect(estimate.source).toBe('config');
    expect(estimate.rounds_per_day).toBeCloseTo(DAY_MS / 39_000, 6);
  });
});

describe('special payouts (each winning bet at its own multiplier)', () => {
  it('Salad pays every non-fast-food bet and no fast-food bet', () => {
    const bets = [bet('g-tomato', 1_000n), bet('g-corn', 3_000n), bet('g-steak', 5_000n), bet('g-hotdog', 1_000n)];
    const result = allocateSpecialRoundPayouts(bets, SALAD);
    expect(result.total_payout).toBe(1_000n * 5n + 3_000n * 5n);
    expect(result.total_winning_stake).toBe(4_000n);
    expect([...result.winning_bet_ids].sort()).toEqual([bets[0]!.id, bets[1]!.id].sort());
  });

  it('Pizza: 1,000 on Grilled steak pays 45,000; all four fast-food bets win at their own multipliers', () => {
    expect(allocateSpecialRoundPayouts([bet('g-steak', 1_000n)], PIZZA).total_payout).toBe(45_000n);
    const bets = [bet('g-hotdog', 1_000n), bet('g-kebab', 1_000n), bet('g-ham', 1_000n), bet('g-steak', 1_000n), bet('g-carrot', 20_000n)];
    const result = allocateSpecialRoundPayouts(bets, PIZZA);
    expect(result.total_payout).toBe(10_000n + 15_000n + 25_000n + 45_000n);
    expect(result.winning_bet_ids.size).toBe(4);
    expect(result.payout_by_bet.get(bets[4]!.id)).toBeUndefined();
  });

  it('Fruits pays all 7 fruit options but never Monkey Crown Gem', () => {
    const fruit_bets = MONK.filter((option) => option.code !== 'DIAMOND').map((option) => bet(option.id, 1_000n));
    const gem = bet('m-gem', 10_000n);
    const result = allocateSpecialRoundPayouts([...fruit_bets, gem], FRUITS);
    expect(result.winning_bet_ids.size).toBe(7);
    expect(result.winning_bet_ids.has(gem.id)).toBe(false);
    expect(result.total_payout).toBe(1_000n * (50n + 24n + 14n + 10n + 9n + 7n + 5n));
  });

  it('Jackpot pays ONLY Monkey Crown Gem (1,000 → 3,000 at its 3x); every fruit bet loses', () => {
    const fruit_bets = MONK.filter((option) => option.code !== 'DIAMOND').map((option) => bet(option.id, 1_000n));
    const gem = bet('m-gem', 1_000n);
    const result = allocateSpecialRoundPayouts([...fruit_bets, gem], JACKPOT);
    expect(result.total_payout).toBe(3_000n);
    expect([...result.winning_bet_ids]).toEqual([gem.id]);
    for (const fruit of fruit_bets) expect(result.payout_by_bet.has(fruit.id)).toBe(false);
  });

  it('a player on both groups is paid only for the winning group; several bets add up', () => {
    const bets = [bet('g-steak', 2_000n, 1), bet('g-steak', 3_000n, 2), bet('g-ham', 1_000n, 3), bet('g-tomato', 50_000n, 4)];
    const result = allocateSpecialRoundPayouts(bets, PIZZA);
    expect(result.total_payout).toBe(5_000n * 45n + 1_000n * 25n);
    const rows = [...result.payout_by_bet.values()].reduce((sum, value) => sum + value, 0n);
    expect(rows).toBe(result.total_payout);
    expect(result.payout_by_bet.has(bets[3]!.id)).toBe(false);
  });

  it('no bets on the winning group: nothing is paid (the round still counts as fired)', () => {
    const result = allocateSpecialRoundPayouts([bet('g-tomato', 1_000n)], PIZZA);
    expect(result.total_payout).toBe(0n);
    expect(result.winning_bet_ids.size).toBe(0);
  });

  it('a normal round is the one-option case of the same allocation', () => {
    const bets = [bet('g-ham', 1_000n), bet('g-ham', 3n), bet('g-steak', 1_000n)];
    const result = allocateSpecialRoundPayouts(bets, groupOf(GREEDY, ['HAM']));
    expect(result.total_payout).toBe(1_003n * 25n);
  });

  it('per-bet rows always add up to the credit, also with fractional multipliers', () => {
    const winners = [{ option_id: 'x', payout_numerator: 3n, payout_denominator: 2n }];
    const bets = [bet('x', 1n, 1), bet('x', 1n, 2), bet('x', 1n, 3)];
    const result = allocateSpecialRoundPayouts(bets, winners);
    expect(result.total_payout).toBe(4n); // floor(3 × 1.5)
    expect([...result.payout_by_bet.values()].reduce((sum, value) => sum + value, 0n)).toBe(4n);
  });
});

describe('Top 3 across the winning group', () => {
  it('ranks by total gross payout over all winning options of the group', () => {
    const top = rankSpecialTopWinners(
      [
        { user_id: 'a', option_id: 'g-steak', stake: 1_000n, bet_count: 1, first_bet_at: new Date(5) },
        { user_id: 'b', option_id: 'g-hotdog', stake: 3_000n, bet_count: 2, first_bet_at: new Date(1) },
        { user_id: 'b', option_id: 'g-ham', stake: 1_000n, bet_count: 1, first_bet_at: new Date(2) },
        { user_id: 'c', option_id: 'g-kebab', stake: 1_000n, bet_count: 1, first_bet_at: new Date(3) },
        { user_id: 'd', option_id: 'g-tomato', stake: 99_000n, bet_count: 1, first_bet_at: new Date(0) },
      ],
      PIZZA,
    );
    expect(top.map((row) => [row.user_id, row.total_payout])).toEqual([
      ['b', '55000'],
      ['a', '45000'],
      ['c', '15000'],
    ]);
    expect(top[0]).toMatchObject({ rank: 1, winning_stake: '4000', bet_count: 3 });
  });
});

describe('added RTP per option and the audit token', () => {
  it('p = 1/1350 adds ~3.33% of stake to a 45x bet', () => {
    expect(addedRtpPct(Math.round(PPB / 1350), 45n, 1n)).toBeCloseTo(3.333, 2);
    expect(addedRtpPct(Math.round(PPB / 2150), 3n, 1n)).toBeCloseTo(0.1395, 3);
  });

  it('the audit token is independent of option order', () => {
    expect(specialWinnerToken('PIZZA', ['b', 'a'])).toBe(specialWinnerToken('PIZZA', ['a', 'b']));
    expect(specialWinnerToken('PIZZA', ['a'])).not.toBe(specialWinnerToken('SALAD', ['a']));
  });
});

/**
 * Full-day simulations: every round draws independently with the same p.
 * Proves the configured value is the mean, that 0-days and multi-days both
 * happen, and that a late-day round is no more likely after a quiet morning.
 */
describe('full-day simulation (independent draws)', () => {
  const simulate = (input: { seed: string; days: number; rounds_per_day: number; expected: Array<{ type: string; per_day: number }> }) => {
    const roll = seededRolls(input.seed);
    const chances = input.expected.map((item) => ({ type: item.type, probability_ppb: perRoundProbabilityPpb(item.per_day, input.rounds_per_day) }));
    const days: Array<Array<{ round: number; type: string }>> = [];
    for (let day = 0; day < input.days; day += 1) {
      const fired: Array<{ round: number; type: string }> = [];
      for (let round = 0; round < input.rounds_per_day; round += 1) {
        const type = drawSpecialType(chances, roll());
        if (type) fired.push({ round, type });
      }
      days.push(fired);
    }
    return { days, chances };
  };

  const meanOf = (days: Array<Array<{ type: string }>>, type: string) =>
    days.reduce((sum, day) => sum + day.filter((item) => item.type === type).length, 0) / days.length;

  it('Greedy Salad=2 / Pizza=1: daily means match, 0-days and multi-days occur', () => {
    const { days } = simulate({ seed: 'greedy', days: 1500, rounds_per_day: 1347, expected: [{ type: 'SALAD', per_day: 2 }, { type: 'PIZZA', per_day: 1 }] });
    expect(meanOf(days, 'SALAD')).toBeGreaterThan(1.88);
    expect(meanOf(days, 'SALAD')).toBeLessThan(2.12);
    expect(meanOf(days, 'PIZZA')).toBeGreaterThan(0.92);
    expect(meanOf(days, 'PIZZA')).toBeLessThan(1.08);
    const pizza_counts = days.map((day) => day.filter((item) => item.type === 'PIZZA').length);
    expect(pizza_counts.filter((count) => count === 0).length / days.length).toBeGreaterThan(0.3); // e^-1 ≈ 0.37
    expect(pizza_counts.some((count) => count >= 3)).toBe(true);
    // Never two specials in one round.
    for (const day of days) expect(new Set(day.map((item) => item.round)).size).toBe(day.length);
  });

  it('Monk Wheel Fruits=1 / Jackpot=1: both average ~1 per day', () => {
    const { days } = simulate({ seed: 'monk', days: 1500, rounds_per_day: 2152, expected: [{ type: 'FRUITS', per_day: 1 }, { type: 'JACKPOT', per_day: 1 }] });
    for (const type of ['FRUITS', 'JACKPOT']) {
      expect(meanOf(days, type)).toBeGreaterThan(0.92);
      expect(meanOf(days, type)).toBeLessThan(1.08);
    }
  });

  it('0 = off: no special ever fires', () => {
    const { days } = simulate({ seed: 'off', days: 50, rounds_per_day: 1347, expected: [{ type: 'SALAD', per_day: 0 }, { type: 'PIZZA', per_day: 0 }] });
    expect(days.every((day) => day.length === 0)).toBe(true);
  });

  it('late-day chance after a quiet day so far is still p (no catch-up to exploit)', () => {
    const rounds_per_day = 1347;
    const { days, chances } = simulate({ seed: 'late', days: 4000, rounds_per_day, expected: [{ type: 'PIZZA', per_day: 1 }, { type: 'SALAD', per_day: 0 }] });
    const p = chances[0]!.probability_ppb / PPB;
    const late_start = Math.floor(rounds_per_day * 0.9);
    let quiet_days = 0;
    let late_specials = 0;
    for (const day of days) {
      if (day.some((item) => item.round < late_start)) continue;
      quiet_days += 1;
      late_specials += day.filter((item) => item.round >= late_start).length;
    }
    const late_rounds = quiet_days * (rounds_per_day - late_start);
    const observed = late_specials / late_rounds;
    // Same per-round chance as overall (a guaranteed count would make it ~7x higher here).
    expect(quiet_days).toBeGreaterThan(1000);
    expect(observed).toBeGreaterThan(p * 0.6);
    expect(observed).toBeLessThan(p * 1.4);
  });

  it('a simulated day pays every special round correctly (winners and totals)', () => {
    const roll = seededRolls('payout-day');
    const chances = [
      { type: 'SALAD', probability_ppb: perRoundProbabilityPpb(2, 1347) },
      { type: 'PIZZA', probability_ppb: perRoundProbabilityPpb(1, 1347) },
    ];
    let checked = 0;
    for (let round = 0; round < 1347 * 5; round += 1) {
      const type = drawSpecialType(chances, roll());
      if (!type) continue;
      const group = type === 'SALAD' ? SALAD : PIZZA;
      const bets = GREEDY.flatMap((option) => [bet(option.id, BigInt(1_000 + (roll() % 20_000))), bet(option.id, 1_000n)]);
      const result = allocateSpecialRoundPayouts(bets, group);
      const expected = bets
        .filter((item) => group.some((winner) => winner.option_id === item.option_version_id))
        .reduce((sum, item) => sum + item.amount * group.find((winner) => winner.option_id === item.option_version_id)!.payout_numerator, 0n);
      expect(result.total_payout).toBe(expected);
      expect(result.winning_bet_ids.size).toBe(8); // 4 options × 2 bets
      checked += 1;
    }
    expect(checked).toBeGreaterThan(5);
  });
});
