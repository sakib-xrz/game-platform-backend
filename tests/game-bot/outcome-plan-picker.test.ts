import { describe, expect, it } from 'vitest';
import type { BiasedBetStake, BiasedOption } from '@/modules/game-bot/biased-outcome';
import {
  applyLimits,
  canAlwaysAvoidLoss,
  correctedRtp,
  drawOption,
  humanPayouts,
  isTargetReachable,
  lossRoom,
  MAX_CORRECTION,
  pickPlanWinner,
  targetRtpBps,
  tiltedChances,
} from '@/modules/game-bot/outcome-plan-picker';

const option = (id: string, mult: number, weight = 1): BiasedOption => ({
  id,
  probability_weight: BigInt(weight),
  payout_numerator: BigInt(mult),
  payout_denominator: 1n,
});
const bet = (user_id: string, option_id: string, amount: bigint | number, is_bot = false): BiasedBetStake => ({
  user_id, option_id, amount: BigInt(amount), is_bot,
});

const GREEDY = [
  option('hot-dog', 10, 45), option('kebab', 15, 30), option('ham', 25, 18), option('steak', 45, 10),
  option('carrot', 5, 90), option('corn', 5, 90), option('cabbage', 5, 90), option('tomato', 5, 90),
];
const LUCKY = [option('apple', 2, 4), option('melon', 2, 4), option('77', 8, 1)];
const TEEN = [option('a', 2), option('b', 2), option('c', 2)];
const CLASSIC = [4, 5, 6, 7, 8, 10, 15, 20].map((mult) => option(`x${mult}`, mult, Math.round(1000 / mult)));
const GAMES = { greedy: GREEDY, classic: CLASSIC, lucky: LUCKY, teen: TEEN };

/** Seeded generator (mulberry32), so a failure can be repeated exactly. */
const seeded = (seed: number) => {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const random = (below: bigint) => ({ value: BigInt(Math.floor(next() * Number(below))), entropy_digest: 'seeded' });
  return { next, random };
};
const NO_LIMITS = { budget_room: null, daily_room: 10n ** 15n, round_cap: 0n };
const NOTHING = { wagered: 0n, paid_out: 0n };

describe('plan targets and payouts', () => {
  it('turns profit and loss into the return to players', () => {
    expect(targetRtpBps('profit', 1000)).toBe(9000);
    expect(targetRtpBps('loss', 1000)).toBe(11000);
    expect(targetRtpBps('profit', 0)).toBe(10000);
  });

  it('counts only real players', () => {
    const { stake, payouts } = humanPayouts(LUCKY, [bet('p', 'apple', 100), bet('bot', 'melon', 9999, true)]);
    expect(stake).toBe(100n);
    expect(payouts.map((item) => item.payout)).toEqual([200n, 0n, 0n]);
  });

  it('never under-states a payout because of per-bet rounding', () => {
    const odd: BiasedOption = { id: 'x', probability_weight: 1n, payout_numerator: 3n, payout_denominator: 2n };
    const { payouts } = humanPayouts([odd], [bet('a', 'x', 1), bet('b', 'x', 1), bet('c', 'x', 1)]);
    expect(payouts[0]!.payout).toBe(4n); // paid per player: 1 + 1 + 1 = 3
  });

  it('rejects an option with an invalid payout', () => {
    expect(() => humanPayouts([{ ...TEEN[0]!, payout_denominator: 0n }], [])).toThrow();
  });
});

describe('canAlwaysAvoidLoss', () => {
  it('accepts the real games, including the exact 3 × 3x limit', () => {
    for (const options of Object.values(GAMES)) expect(canAlwaysAvoidLoss(options)).toBe(true);
    expect(canAlwaysAvoidLoss([option('a', 3), option('b', 3), option('c', 3)])).toBe(true);
  });

  it('rejects payouts that players could always beat, and empty or broken configs', () => {
    expect(canAlwaysAvoidLoss([option('a', 3), option('b', 3)])).toBe(false);
    expect(canAlwaysAvoidLoss([option('a', 4), option('b', 3), option('c', 3)])).toBe(false);
    expect(canAlwaysAvoidLoss([])).toBe(false);
    expect(canAlwaysAvoidLoss([option('a', 0)])).toBe(false);
  });
});

describe('money limits', () => {
  const { stake, payouts } = humanPayouts(LUCKY, [bet('p', 'apple', 1000)]);

  it('uses the smaller room and never a negative one', () => {
    expect(lossRoom({ budget_room: 50n, daily_room: 70n })).toBe(50n);
    expect(lossRoom({ budget_room: null, daily_room: 70n })).toBe(70n);
    expect(lossRoom({ budget_room: -5n, daily_room: 70n })).toBe(0n);
  });

  it('allows a loss of exactly the room left, and not one coin more', () => {
    const ids = (room: bigint) => applyLimits(payouts, stake, { ...NO_LIMITS, budget_room: room }).allowed.map((i) => i.option.id);
    expect(ids(1000n)).toContain('apple');
    expect(ids(999n)).not.toContain('apple');
    expect(applyLimits(payouts, stake, { ...NO_LIMITS, daily_room: 999n }).limited).toBe(true);
  });

  it('respects the round cap, and takes the cheapest options when nothing fits', () => {
    expect(applyLimits(payouts, stake, { ...NO_LIMITS, round_cap: 1999n }).allowed.map((i) => i.option.id)).not.toContain('apple');
    const all = humanPayouts(TEEN, [bet('p', 'a', 100), bet('p', 'b', 200), bet('p', 'c', 300)]);
    expect(applyLimits(all.payouts, all.stake, { ...NO_LIMITS, round_cap: 1n }).allowed.map((i) => i.option.id)).toEqual(['a']);
  });
});

describe('chances that hit the target', () => {
  const mean = (items: ReturnType<typeof humanPayouts>['payouts'], stake: bigint, chances: number[]) =>
    items.reduce((sum, item, i) => sum + chances[i]! * (Number(item.payout) / Number(stake)), 0);

  it.each([1, 0.9, 0.4, 1.01, 1.1, 1.3])('returns %d on average whenever the bets allow it', (rtp) => {
    const { next } = seeded(7);
    let reachable_rounds = 0;
    for (const options of Object.values(GAMES)) {
      for (let round = 0; round < 300; round += 1) {
        const bets = Array.from({ length: 1 + Math.floor(next() * 6) }, (_, i) =>
          bet(`p${i}`, options[Math.floor(next() * options.length)]!.id, 10 + Math.floor(next() * 50_000)));
        const { stake, payouts } = humanPayouts(options, bets);
        const { chances, reachable } = tiltedChances(payouts, stake, rtp);
        expect(chances.every((c) => Number.isFinite(c) && c >= 0)).toBe(true);
        expect(chances.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
        if (!reachable) continue;
        reachable_rounds += 1;
        expect(mean(payouts, stake, chances)).toBeCloseTo(rtp, 5);
      }
    }
    expect(reachable_rounds).toBeGreaterThan(300);
  });

  it('hits the target for a bet on only a 45x jackpot (the old engine could not)', () => {
    const { stake, payouts } = humanPayouts(GREEDY, [bet('p', 'steak', 1000)]);
    const { chances } = tiltedChances(payouts, stake, 0.9);
    expect(chances[3]!).toBeCloseTo(0.9 / 45, 6);
  });

  it('gives the closest result when the target is out of reach', () => {
    const { stake, payouts } = humanPayouts(TEEN, [bet('p', 'a', 100), bet('p', 'b', 100), bet('p', 'c', 100)]);
    const result = tiltedChances(payouts, stake, 1.1);
    expect(result.reachable).toBe(false);
    expect(mean(payouts, stake, result.chances)).toBeCloseTo(2 / 3, 6);
    expect(isTargetReachable(payouts, stake, 11000)).toBe(false);
    expect(isTargetReachable(humanPayouts(TEEN, [bet('p', 'a', 100)]).payouts, 100n, 11000)).toBe(true);
  });

  it('handles huge amounts and zero weights', () => {
    const huge = 10n ** 17n;
    const options = [option('a', 2, 0), option('b', 2, 0), option('c', 2, 0)];
    const { stake, payouts } = humanPayouts(options, [bet('p', 'a', huge), bet('p', 'b', 1)]);
    const { chances } = tiltedChances(payouts, stake, 1.1);
    expect(mean(payouts, stake, chances)).toBeCloseTo(1.1, 5);
  });

  it('never draws an option with no chance', () => {
    const { payouts } = humanPayouts(TEEN, [bet('p', 'a', 100)]);
    const first = drawOption(payouts, [0, 1, 0], () => ({ value: 0n, entropy_digest: '' }));
    const last = drawOption(payouts, [0, 1, 0], (below) => ({ value: below - 1n, entropy_digest: '' }));
    expect([first.item.option.id, last.item.option.id]).toEqual(['b', 'b']);
  });
});

describe('making up earlier misses', () => {
  it('does nothing at the start or when exactly on target', () => {
    expect(correctedRtp(11000, NOTHING, 100n)).toBeCloseTo(1.1, 9);
    expect(correctedRtp(9000, { wagered: 1000n, paid_out: 900n }, 100n)).toBeCloseTo(0.9, 9);
  });

  it('pays more after paying too little and less after paying too much, within bounds', () => {
    expect(correctedRtp(9000, { wagered: 1000n, paid_out: 700n }, 100n)).toBeCloseTo(0.9 + 200 / 2000, 6);
    expect(correctedRtp(9000, { wagered: 10n ** 15n, paid_out: 0n }, 1n)).toBeCloseTo(0.9 + MAX_CORRECTION, 9);
    expect(correctedRtp(9000, { wagered: 0n, paid_out: 10n ** 15n }, 1n)).toBeCloseTo(0.9 - MAX_CORRECTION, 9);
    expect(correctedRtp(1000, { wagered: 0n, paid_out: 10n ** 15n }, 1n)).toBe(0);
  });
});

describe('long simulations (seeded)', () => {
  const simulate = (options: BiasedOption[], rtp_bps: number, rounds: number, seed: number, budget: bigint | null) => {
    const { next, random } = seeded(seed);
    const totals = { wagered: 0n, paid_out: 0n };
    let worst_loss = 0n;
    for (let round = 0; round < rounds; round += 1) {
      // One pick per player, so every target here is within reach.
      const picked = options[Math.floor(next() * options.length)]!.id;
      const bets = [bet('p', picked, 100 + Math.floor(next() * 900))];
      const { stake, payouts } = humanPayouts(options, bets);
      const budget_room = budget === null ? null : budget - (totals.paid_out - totals.wagered);
      const { allowed } = applyLimits(payouts, stake, { ...NO_LIMITS, budget_room });
      const pick = pickPlanWinner({ allowed, stake, target_rtp_bps: rtp_bps, totals, random });
      totals.wagered += stake;
      totals.paid_out += pick.payout;
      const loss = totals.paid_out - totals.wagered;
      if (loss > worst_loss) worst_loss = loss;
    }
    return { rtp: Number(totals.paid_out) / Number(totals.wagered), worst_loss };
  };

  for (const [name, options] of Object.entries(GAMES)) {
    it.each([
      ['10% profit', 9000], ['60% profit', 4000], ['break even', 10000], ['1% loss', 10100], ['10% loss', 11000], ['30% loss', 13000],
    ])(`${name}: reaches %s`, (_label, bps) => {
      expect(Math.abs(simulate(options, bps, 10_000, 42, null).rtp - bps / 10_000)).toBeLessThan(0.02);
    });
  }

  it('never goes over the budget, whatever players bet', () => {
    for (const options of Object.values(GAMES)) {
      for (let seed = 1; seed <= 40; seed += 1) {
        const { next, random } = seeded(seed);
        const budget = BigInt(1 + Math.floor(next() * 50_000));
        const totals = { wagered: 0n, paid_out: 0n };
        for (let round = 0; round < 250; round += 1) {
          const bets = Array.from({ length: 1 + Math.floor(next() * 8) }, (_, i) =>
            bet(`p${i}`, options[Math.floor(next() * options.length)]!.id, 1 + Math.floor(next() * 20_000)));
          const { stake, payouts } = humanPayouts(options, bets);
          const { allowed } = applyLimits(payouts, stake, {
            budget_room: budget - (totals.paid_out - totals.wagered),
            daily_room: 10n ** 12n,
            round_cap: next() < 0.5 ? 0n : BigInt(Math.floor(next() * 30_000)),
          });
          const pick = pickPlanWinner({ allowed, stake, target_rtp_bps: 13000, totals, random });
          totals.wagered += stake;
          totals.paid_out += pick.payout;
          expect(totals.paid_out - totals.wagered <= budget).toBe(true);
        }
      }
    }
  });
});
