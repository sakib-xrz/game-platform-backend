import { describe, expect, it, vi } from 'vitest';
import { pickTargetWinner, playerNetIfWins, recordWinTargetProgress, type ActiveWinTarget } from '@/modules/game-bot/player-win-target';
import type { BiasedBetStake, BiasedOption } from '@/modules/game-bot/biased-outcome';

const option = (id: string, mult: number): BiasedOption => ({ id, probability_weight: 100n, payout_numerator: BigInt(mult), payout_denominator: 1n });
const bet = (user_id: string, option_id: string, amount: number, is_bot = false): BiasedBetStake => ({ user_id, option_id, amount: BigInt(amount), is_bot });
const target = (remaining: number, win_chance_pct = 100): ActiveWinTarget => ({ id: 't1', user_id: 'vip', remaining: BigInt(remaining), win_chance_pct });

const options = [option('x2', 2), option('x5', 5), option('x10', 10), option('x45', 45)];

describe('player win target', () => {
  it('counts the net result of every stake the player placed this round', () => {
    const bets = [bet('vip', 'x5', 1000), bet('vip', 'x2', 500)];
    expect(playerNetIfWins('vip', options[1]!, bets)).toBe(3500n); // 5000 − 1500
    expect(playerNetIfWins('vip', options[0]!, bets)).toBe(-500n); // 1000 − 1500
  });

  it('always makes a targeted player win when the chance is 100%', () => {
    const bets = [bet('vip', 'x5', 1000), bet('bot', 'x2', 9000, true)];
    for (let i = 0; i < 50; i += 1) {
      expect(pickTargetWinner(options, bets, [target(90_000)])?.option_id).toBe('x5');
    }
  });

  it('never steers when the chance is 0%', () => {
    const bets = [bet('vip', 'x5', 1000)];
    expect(pickTargetWinner(options, bets, [target(90_000, 0)])).toBeNull();
  });

  it('prefers a win that fits the remaining target over a bigger one', () => {
    const bets = [bet('vip', 'x2', 1000), bet('vip', 'x45', 1000)];
    // x2 nets 0 (2000 − 2000), x45 nets 43,000; with 50,000 left x45 fits.
    expect(pickTargetWinner(options, bets, [target(50_000)])?.option_id).toBe('x45');
  });

  it('skips a win that would overshoot the remaining target by more than 2×', () => {
    const bets = [bet('vip', 'x45', 10_000)]; // nets 440,000
    expect(pickTargetWinner(options, bets, [target(90_000)])).toBeNull();
  });

  it('among fitting wins, picks the one that pays other real players least', () => {
    const bets = [bet('vip', 'x5', 1000), bet('vip', 'x10', 500), bet('other', 'x10', 5000)];
    // vip nets 3500 on x5 and 3500 on x10, but x10 also pays "other" 50,000.
    expect(pickTargetWinner(options, bets, [target(90_000)])?.option_id).toBe('x5');
  });

  it('does nothing when the targeted player did not bet', () => {
    expect(pickTargetWinner(options, [bet('someone', 'x5', 1000)], [target(90_000)])).toBeNull();
  });
});

describe('win target progress', () => {
  const fakeTx = (row: { target_coins: bigint; won_coins: bigint } | null) => {
    const updates: any[] = [];
    const tx = {
      playerWinTarget: {
        findFirst: vi.fn(async () => (row ? { id: 't1', ...row } : null)),
        update: vi.fn(async (args: any) => { updates.push(args); return {}; }),
      },
    };
    return { tx: tx as any, updates };
  };

  it('adds the round net result and keeps the target running below the goal', async () => {
    const { tx, updates } = fakeTx({ target_coins: 90_000n, won_coins: 10_000n });
    await recordWinTargetProgress(tx, { user_id: 'vip', game_code: 'greedy', stake: 1000n, payout: 5000n });
    expect(updates[0].data.won_coins).toBe(14_000n);
    expect(updates[0].data.rounds_won).toEqual({ increment: 1 });
    expect(updates[0].data.status).toBeUndefined();
  });

  it('completes the target once net winnings reach it', async () => {
    const { tx, updates } = fakeTx({ target_coins: 90_000n, won_coins: 88_000n });
    await recordWinTargetProgress(tx, { user_id: 'vip', game_code: 'greedy', stake: 1000n, payout: 5000n });
    expect(updates[0].data.won_coins).toBe(92_000n);
    expect(updates[0].data.status).toBe('completed');
  });

  it('counts a lost round against the target', async () => {
    const { tx, updates } = fakeTx({ target_coins: 90_000n, won_coins: 0n });
    await recordWinTargetProgress(tx, { user_id: 'vip', game_code: 'greedy', stake: 2000n, payout: 0n });
    expect(updates[0].data.won_coins).toBe(-2000n);
    expect(updates[0].data.rounds_won).toEqual({ increment: 0 });
  });

  it('does nothing for players without a target', async () => {
    const { tx, updates } = fakeTx(null);
    await recordWinTargetProgress(tx, { user_id: 'vip', game_code: 'greedy', stake: 2000n, payout: 0n });
    expect(updates).toHaveLength(0);
  });
});
