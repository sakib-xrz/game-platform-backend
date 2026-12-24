import { describe, expect, it } from 'vitest';
import type { BiasedBetStake, BiasedOption } from '@/modules/game-bot/biased-outcome';
import { pickFairWinner } from '@/modules/game-bot/fair-outcome';
import {
  applyUserProfitCaps,
  buildUserRoundWinRules,
  doesSpecialRoundBreakUserCaps,
  evaluateUserRoundWinRule,
  microWinCapFor,
  type UserProfitHistory,
} from '@/modules/game-bot/user-profit-cap';
import { humanPayouts } from '@/modules/game-bot/outcome-plan-picker';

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
const TEEN_PATTI = [option('A', 2, 1), option('B', 2, 1), option('C', 2, 1)];

const bet = (user_id: string, option_id: string, amount: number): BiasedBetStake => ({
  user_id, option_id, amount: BigInt(amount), is_bot: false,
});

describe('per-user monthly profit cap & pacing', () => {
  const CAP = 1_000_000n; // 10 lakh

  it('tapers max single-round net win smoothly as a player climbs toward 10 lakh', () => {
    const ctx = { max_user_monthly_profit_coins: CAP, day_of_month: 15, days_in_month: 30 };
    const fresh = evaluateUserRoundWinRule({ user_id: 'u', month_net: 0n, lifetime_net: 0n, small_wins_only: false }, ctx);
    const mid = evaluateUserRoundWinRule({ user_id: 'u', month_net: 550_000n, lifetime_net: 550_000n, small_wins_only: false }, ctx);
    const near = evaluateUserRoundWinRule({ user_id: 'u', month_net: 900_000n, lifetime_net: 900_000n, small_wins_only: false }, ctx);
    const at_cap = evaluateUserRoundWinRule({ user_id: 'u', month_net: 1_000_000n, lifetime_net: 1_000_000n, small_wins_only: false }, ctx);

    expect(fresh.tier).toBe('normal');
    expect(fresh.max_net_win).toBe(1_000_000n);
    expect(mid.tier).toBe('paced');
    expect(mid.max_net_win!).toBeLessThan(450_000n);
    expect(near.tier).toBe('paced');
    expect(near.max_net_win!).toBeLessThanOrEqual(100_000n);
    expect(at_cap.tier).toBe('micro');
    expect(at_cap.max_net_win).toBe(0n);
  });

  it('never lets any player exceed the 10-lakh monthly profit cap across a simulated month', () => {
    const random = seeded(42);
    const month_net = new Map<string, bigint>();
    const players = ['aggro_1', 'aggro_2', 'aggro_3', 'regular_1', 'regular_2', 'regular_3'];
    for (const p of players) month_net.set(p, 0n);

    for (let day = 1; day <= 30; day += 1) {
      for (let round = 0; round < 150; round += 1) {
        // Aggressive bettors try huge 45x/25x/10x bets to break past 10 lakh.
        const round_bets: BiasedBetStake[] = [
          bet('aggro_1', GREEDY[(round + day) % GREEDY.length]!.id, 8_000),
          bet('aggro_2', 'STEAK', 10_000),
          bet('aggro_3', 'HOT_DOG', 10_000),
          bet('regular_1', 'TOMATO', 300),
          bet('regular_2', 'CARROT', 300),
          bet('regular_3', 'CORN', 300),
        ];
        const histories: UserProfitHistory[] = players.map((id) => ({
          user_id: id,
          month_net: month_net.get(id)!,
          lifetime_net: month_net.get(id)!,
          small_wins_only: false,
        }));
        const rules = buildUserRoundWinRules(histories, {
          max_user_monthly_profit_coins: CAP,
          day_of_month: day,
          days_in_month: 30,
        });
        const pick = pickFairWinner({
          options: GREEDY,
          bets: round_bets,
          target_rtp_bps: 9_700,
          today: { wagered: 0n, paid_out: 0n },
          limits: { budget_room: null, daily_room: 50_000_000n, round_cap: 0n },
          user_rules: rules,
          random,
        });
        const winner = GREEDY.find((o) => o.id === pick.option_id)!;
        for (const b of round_bets) {
          const payout = b.option_id === winner.id ? (b.amount * winner.payout_numerator) / winner.payout_denominator : 0n;
          const next = month_net.get(b.user_id)! + (payout - b.amount);
          month_net.set(b.user_id, next);
          // Strict invariant: never 1 coin above 10 lakh!
          expect(next).toBeLessThanOrEqual(CAP);
        }
      }
    }
  });
});

describe('high-profit accounts ("3/4 accounts already in huge profit")', () => {
  const CAP = 1_000_000n;
  const MICRO = microWinCapFor(CAP); // 2,500 coins

  it('throttles pre-existing whales to very small wins only, reduces their profit, and keeps normal players near 97% RTP', () => {
    const random = seeded(99);
    // 3 pre-existing high-profit accounts (+18L, +25L, +35L) sharing a table with 6 normal players.
    const whales = new Map<string, bigint>([
      ['whale_1', 1_800_000n],
      ['whale_2', 2_500_000n],
      ['whale_3', 3_500_000n],
    ]);
    const normals = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
    const normal_month = new Map<string, bigint>(normals.map((id) => [id, 0n]));
    let normal_wagered = 0n;
    let normal_paid = 0n;
    let whale_micro_wins = 0;
    let whale_max_single_net_win = 0n;

    for (let round = 0; round < 3_000; round += 1) {
      // Whales alternate between big bets (which must NEVER win) and small 200-coin bets (which may occasionally micro-win <= 2,500).
      const whale_small = round % 4 === 0;
      const round_bets: BiasedBetStake[] = [
        bet('whale_1', 'STEAK', whale_small ? 50 : 5_000),
        bet('whale_2', 'HOT_DOG', whale_small ? 200 : 8_000),
        bet('whale_3', 'TOMATO', whale_small ? 400 : 10_000),
        ...normals.map((id, idx) => bet(id, GREEDY[(round + idx) % 4]!.id, 250)),
      ];

      const histories: UserProfitHistory[] = [
        ...[...whales.entries()].map(([user_id, net]) => ({
          user_id,
          month_net: net,
          lifetime_net: net,
          small_wins_only: false,
        })),
        ...normals.map((user_id) => ({
          user_id,
          month_net: normal_month.get(user_id)!,
          lifetime_net: normal_month.get(user_id)!,
          small_wins_only: false,
        })),
      ];
      const rules = buildUserRoundWinRules(histories, {
        max_user_monthly_profit_coins: CAP,
        day_of_month: 24,
        days_in_month: 31,
      });

      const pick = pickFairWinner({
        options: GREEDY,
        bets: round_bets,
        target_rtp_bps: 9_700,
        today: { wagered: 0n, paid_out: 0n },
        limits: { budget_room: null, daily_room: 50_000_000n, round_cap: 0n },
        user_rules: rules,
        random,
      });
      const winner = GREEDY.find((o) => o.id === pick.option_id)!;

      const profit_before = new Map(whales);
      for (const b of round_bets) {
        const payout = b.option_id === winner.id ? (b.amount * winner.payout_numerator) / winner.payout_denominator : 0n;
        const net = payout - b.amount;
        if (whales.has(b.user_id)) {
          if (net > 0n && profit_before.get(b.user_id)! >= CAP) {
            whale_micro_wins += 1;
            if (net > whale_max_single_net_win) whale_max_single_net_win = net;
            // While a whale is in high profit (>= cap), every win must ONLY be a very small amount!
            expect(net).toBeLessThanOrEqual(MICRO);
          }
          whales.set(b.user_id, whales.get(b.user_id)! + net);
        } else {
          normal_wagered += b.amount;
          normal_paid += payout;
          normal_month.set(b.user_id, normal_month.get(b.user_id)! + net);
        }
      }
    }

    // 1. Whales still occasionally get tiny wins (> 0 wins, never above 2,500 net).
    expect(whale_micro_wins).toBeGreaterThan(0);
    expect(whale_max_single_net_win).toBeLessThanOrEqual(MICRO);

    // 2. Every whale's huge excess profit decreased significantly.
    expect(whales.get('whale_1')!).toBeLessThan(1_800_000n);
    expect(whales.get('whale_2')!).toBeLessThan(2_500_000n);
    expect(whales.get('whale_3')!).toBeLessThan(3_500_000n);

    // 3. Normal players at the exact same table kept ~97% RTP (unaffected by whales!).
    const normal_rtp_pct = (Number(normal_paid) / Number(normal_wagered)) * 100;
    expect(normal_rtp_pct).toBeGreaterThan(93);
    expect(normal_rtp_pct).toBeLessThan(101);
  });

  it('chooses the smallest overshoot if three whales cover every hand in Teen Patti', () => {
    const rules = buildUserRoundWinRules(
      [
        { user_id: 'w1', month_net: 2_000_000n, lifetime_net: 2_000_000n, small_wins_only: true },
        { user_id: 'w2', month_net: 2_000_000n, lifetime_net: 2_000_000n, small_wins_only: true },
        { user_id: 'w3', month_net: 2_000_000n, lifetime_net: 2_000_000n, small_wins_only: true },
      ],
      { max_user_monthly_profit_coins: CAP, day_of_month: 20, days_in_month: 30 },
    );
    const bets = [bet('w1', 'A', 20_000), bet('w2', 'B', 15_000), bet('w3', 'C', 4_000)];
    const { payouts } = humanPayouts(TEEN_PATTI, bets);
    const filtered = applyUserProfitCaps(payouts, bets, rules);
    expect(filtered.allowed.map((x) => x.option.id)).toEqual(['C']);
    expect(filtered.user_limited).toBe(true);
  });

  it('blocks random special rounds that would pay a micro-mode whale or break the monthly cap', () => {
    const rules = buildUserRoundWinRules(
      [
        { user_id: 'whale', month_net: 1_500_000n, lifetime_net: 1_500_000n, small_wins_only: false },
        { user_id: 'normal', month_net: 10_000n, lifetime_net: 10_000n, small_wins_only: false },
      ],
      { max_user_monthly_profit_coins: CAP, day_of_month: 10, days_in_month: 30 },
    );
    const salad_ids = ['TOMATO', 'CARROT', 'CORN', 'CABBAGE'];
    // Whale wins on TOMATO -> blocked.
    expect(doesSpecialRoundBreakUserCaps(GREEDY, salad_ids, [bet('whale', 'TOMATO', 500)], rules)).toBe(true);
    // Normal player wins moderate amount -> allowed.
    expect(doesSpecialRoundBreakUserCaps(GREEDY, salad_ids, [bet('normal', 'TOMATO', 500)], rules)).toBe(false);
  });
});
