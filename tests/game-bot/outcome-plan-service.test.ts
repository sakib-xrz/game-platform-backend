import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '@/lib/prisma';
import type { BiasedBetStake, BiasedOption } from '@/modules/game-bot/biased-outcome';
import { DEFAULT_BOT_POLICY } from '@/modules/game-bot/bot-policy';
import {
  isBudgetUsedUp,
  loadPlanForRound,
  OutcomePlanStaleError,
  recordPlanSettlement,
  reservePlanRound,
  withFreshPlanDecision,
  type PlanReservation,
} from '@/modules/game-bot/outcome-plan.service';
import { DEFAULT_HOUSE_PROFIT_CONFIG } from '@/modules/game-bot/profit-steering.service';
import { selectRoundWinner } from '@/modules/game-bot/select-round-winner';

vi.mock('@/modules/game-bot/steering-telemetry', () => ({ recordSteeringDecision: vi.fn(async () => undefined) }));
// The balance system is off in these tests (its own tests are in house-balance.test.ts).
vi.mock('@/modules/game-bot/house-balance.service', async (original) => ({
  ...(await original<typeof import('@/modules/game-bot/house-balance.service')>()),
  loadHouseBalanceConfig: vi.fn(async () => (await import('@/modules/game-bot/house-balance')).DEFAULT_HOUSE_BALANCE_CONFIG),
}));

const sqlOf = (query: any): string => query.sql ?? (query.strings ?? []).join('?');
const NOW = new Date('2026-12-02T00:00:00Z');

type State = {
  plan?: { loss_budget_coins: bigint | null; status: string; expired: boolean } | null;
  wagered?: bigint;
  paid_out?: bigint;
  profit?: bigint;
  pending?: bigint;
};
/** Answers the plan queries by what they ask for. */
const answer = (state: State) => async (query: any) => {
  const sql = sqlOf(query);
  if (sql.includes('FOR UPDATE')) return state.plan ? [state.plan] : [];
  if (sql.includes('AS pending')) return [{ profit: String(state.profit ?? 0n), pending: String(state.pending ?? 0n) }];
  if (sql.includes('GROUP BY plan_id')) {
    return [{ plan_id: 'plan', wagered: String(state.wagered ?? 0n), paid_out: String(state.paid_out ?? 0n), rounds: 1, unreachable_rounds: 0, limited_rounds: 0 }];
  }
  if (sql.includes('AS now')) return [{ now: NOW }];
  throw new Error(`Unexpected query: ${sql}`);
};

const reservation = (over: Partial<PlanReservation> = {}): PlanReservation => ({
  plan_id: 'plan', game_code: 'lucky-77', stat_date: '2026-12-02', max_daily_loss_coins: 3_000_000n,
  stake: 1000n, payout: 2000n, human_user_ids: ['p'], target_reachable: true, limited: false, ...over,
});
const fakeTx = (state: State) => ({
  $queryRaw: vi.fn(answer(state)),
  $executeRaw: vi.fn(async () => 1),
  houseOutcomePlan: { updateMany: vi.fn(async () => ({ count: 1 })) },
  houseOutcomePlanRound: { create: vi.fn(async () => ({})), update: vi.fn(async () => ({})), findUnique: vi.fn() },
});
const live = (loss_budget_coins: bigint | null = 100_000n) => ({ loss_budget_coins, status: 'active', expired: false });

afterEach(() => vi.restoreAllMocks());

describe('reservePlanRound', () => {
  it('does nothing for a normal round', async () => {
    const tx = fakeTx({});
    await reservePlanRound(tx as any, 'r', undefined);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', null],
    ['stopped', { ...live(), status: 'stopped' }],
    ['past its end time', { ...live(), expired: true }],
  ])('saves nothing when the plan is %s', async (_label, plan) => {
    const tx = fakeTx({ plan });
    await expect(reservePlanRound(tx as any, 'r', reservation())).rejects.toBeInstanceOf(OutcomePlanStaleError);
    expect(tx.houseOutcomePlanRound.create).not.toHaveBeenCalled();
  });

  it('re-checks the budget and the daily limit to the exact coin', async () => {
    // Room 1000, loss 1000: allowed. Room 999: refused.
    await reservePlanRound(fakeTx({ plan: live(1000n) }) as any, 'r', reservation());
    const over_budget = fakeTx({ plan: live(999n) });
    await expect(reservePlanRound(over_budget as any, 'r', reservation())).rejects.toBeInstanceOf(OutcomePlanStaleError);
    expect(over_budget.houseOutcomePlanRound.create).not.toHaveBeenCalled();

    const daily = { plan: live(), profit: -2_999_000n };
    await reservePlanRound(fakeTx(daily) as any, 'r', reservation());
    await expect(reservePlanRound(fakeTx({ ...daily, pending: 1n }) as any, 'r', reservation())).rejects.toBeInstanceOf(OutcomePlanStaleError);
  });

  it('always accepts a round that costs nothing, even with no room left', async () => {
    const tx = fakeTx({ plan: live(null), profit: -9_000_000n });
    await reservePlanRound(tx as any, 'r', reservation({ payout: 1000n }));
    expect(tx.houseOutcomePlanRound.create).toHaveBeenCalledOnce();
  });

  it('completes the plan once its budget is practically used up', async () => {
    const tx = fakeTx({ plan: live(100_000n), wagered: 0n, paid_out: 98_500n });
    await reservePlanRound(tx as any, 'r', reservation({ payout: 1000n }));
    expect(tx.houseOutcomePlan.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'completed', end_reason: 'budget' }),
    }));
    expect(isBudgetUsedUp({ loss_budget_coins: 100_000n }, { wagered: 0n, paid_out: 98_000n })).toBe(false);
    expect(isBudgetUsedUp({ loss_budget_coins: null }, { wagered: 0n, paid_out: 98_000n })).toBe(false);
  });
});

describe('withFreshPlanDecision', () => {
  it('decides again after a plan change, gives up after three tries, and hides no other error', async () => {
    const twice = vi.fn().mockRejectedValueOnce(new OutcomePlanStaleError('x')).mockResolvedValueOnce('ok');
    expect(await withFreshPlanDecision(twice)).toBe('ok');
    const always = vi.fn().mockRejectedValue(new OutcomePlanStaleError('x'));
    await expect(withFreshPlanDecision(always)).rejects.toBeInstanceOf(OutcomePlanStaleError);
    expect(always).toHaveBeenCalledTimes(3);
    const broken = vi.fn().mockRejectedValue(new Error('db down'));
    await expect(withFreshPlanDecision(broken)).rejects.toThrow('db down');
    expect(broken).toHaveBeenCalledOnce();
  });
});

describe('recordPlanSettlement', () => {
  const input = {
    game_code: 'lucky-77', round_id: 'r', stat_date: '2026-12-02',
    players: [{ user_id: 'p', stake: 100n, payout: 200n }, { user_id: 'was_bot', stake: 50n, payout: 400n }],
  };

  it('ignores normal and cancelled rounds', async () => {
    for (const round of [null, { id: 'x', status: 'void', human_user_ids: ['p'] }]) {
      const tx = fakeTx({});
      tx.houseOutcomePlanRound.findUnique.mockResolvedValue(round);
      await recordPlanSettlement(tx as any, input);
      expect(tx.$executeRaw).not.toHaveBeenCalled();
      expect(tx.houseOutcomePlanRound.update).not.toHaveBeenCalled();
    }
  });

  it('mirrors the house figures, but only players real at the draw use the plan budget', async () => {
    const tx = fakeTx({});
    tx.houseOutcomePlanRound.findUnique.mockResolvedValue({ id: 'x', status: 'reserved', human_user_ids: ['p'] });
    await recordPlanSettlement(tx as any, input);
    expect((tx.$executeRaw.mock.calls as any)[0][0].values).toEqual(expect.arrayContaining([150n, 600n]));
    expect(tx.houseOutcomePlanRound.update).toHaveBeenCalledWith({
      where: { id: 'x' },
      data: { actual_stake: { increment: 100n }, actual_payout: { increment: 200n } },
    });
  });
});

describe('choosing the rules for a round', () => {
  const options: BiasedOption[] = [
    { id: 'apple', probability_weight: 4n, payout_numerator: 2n, payout_denominator: 1n },
    { id: 'melon', probability_weight: 4n, payout_numerator: 2n, payout_denominator: 1n },
    { id: '77', probability_weight: 1n, payout_numerator: 8n, payout_denominator: 1n },
  ];
  const bets: BiasedBetStake[] = [{ user_id: 'p', option_id: 'apple', amount: 1000n, is_bot: false }];
  const plan = {
    id: 'plan', game_code: 'lucky-77', direction: 'loss', target_bps: 1000, loss_budget_coins: 100_000n as bigint | null,
    starts_at: new Date('2026-12-01T00:00:00Z'), ends_at: new Date('2026-12-05T00:00:00Z') as Date | null,
  };
  const started = new Date('2026-12-01T12:00:00Z');
  const play = (over: object = {}) =>
    selectRoundWinner({ options, bets, policy: DEFAULT_BOT_POLICY, game_code: 'lucky-77', round_started_at: started, ...over });

  let state: State;
  beforeEach(() => {
    state = {};
    vi.spyOn(prisma, '$queryRaw').mockImplementation(((query: any) => answer(state)(query)) as any);
    vi.spyOn(prisma.houseOutcomePlan, 'findFirst').mockResolvedValue(plan as any);
    vi.spyOn(prisma.houseOutcomePlan, 'updateMany').mockResolvedValue({ count: 1 });
    vi.spyOn(prisma.gameHouseProfitConfig, 'findFirst').mockResolvedValue({ ...DEFAULT_HOUSE_PROFIT_CONFIG } as any);
    vi.spyOn(prisma.playerWinTarget, 'findMany').mockResolvedValue([]);
    // Only the normal rules read these.
    vi.spyOn(prisma.gamePlayerRiskState, 'findMany').mockRejectedValue(new Error('normal rules were used'));
  });

  it('covers only rounds whose betting opened after the plan began', async () => {
    expect((await loadPlanForRound('lucky-77', plan.starts_at))?.id).toBe('plan');
    expect(await loadPlanForRound('lucky-77', new Date(plan.starts_at.getTime() - 1))).toBeNull();
    expect(await loadPlanForRound('lucky-77', null)).toBeNull();
  });

  it('completes an expired plan and goes back to the normal rules', async () => {
    vi.spyOn(prisma.houseOutcomePlan, 'findFirst').mockResolvedValue({ ...plan, ends_at: NOW } as any);
    expect(await loadPlanForRound('lucky-77', started)).toBeNull();
    expect(prisma.houseOutcomePlan.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'completed', end_reason: 'time' }),
    }));
  });

  it('never falls back to the normal rules when plan data cannot be read', async () => {
    vi.spyOn(prisma.houseOutcomePlan, 'findFirst').mockRejectedValue(new Error('db down'));
    await expect(play()).rejects.toThrow('db down');
    vi.spyOn(prisma.houseOutcomePlan, 'findFirst').mockResolvedValue(plan as any);
    vi.spyOn(prisma.gameHouseProfitConfig, 'findFirst').mockRejectedValue(new Error('config down'));
    await expect(play()).rejects.toThrow('config down');
  });

  it('decides with the plan (not the weekly guarantee) and returns what to reserve', async () => {
    let wins = 0;
    for (let i = 0; i < 2000; i += 1) {
      const result = await play();
      expect(result.plan_reservation).toMatchObject({ plan_id: 'plan', stake: 1000n, human_user_ids: ['p'], target_reachable: true });
      expect(result.plan_reservation!.payout).toBe(result.option_id === 'apple' ? 2000n : 0n);
      if (result.option_id === 'apple') wins += 1;
    }
    expect(Math.abs(wins / 2000 - 0.55)).toBeLessThan(0.06); // 110% return at 2x
  });

  it('never picks a loss the budget or the daily limit cannot cover', async () => {
    for (const limited of [{ wagered: 0n, paid_out: 99_001n }, { profit: -2_999_001n }, { profit: -2_900_000n, pending: 99_001n }]) {
      state = limited;
      for (let i = 0; i < 100; i += 1) expect((await play()).option_id).not.toBe('apple');
    }
  });

  it('lets a player win target go first, but only inside the money limits', async () => {
    const target = { id: 't', user_id: 'p', target_coins: 50_000n, won_coins: 0n, win_chance_pct: 100 };
    vi.spyOn(prisma.playerWinTarget, 'findMany').mockResolvedValue([target] as any);
    for (let i = 0; i < 50; i += 1) expect((await play()).option_id).toBe('apple');
    state = { wagered: 0n, paid_out: 99_001n };
    for (let i = 0; i < 100; i += 1) expect((await play()).option_id).not.toBe('apple');
  });

  it('leaves rounds without real players alone', async () => {
    const result = await selectRoundWinner({
      options, bets: [{ ...bets[0]!, is_bot: true }], policy: { ...DEFAULT_BOT_POLICY, enabled: false },
      game_code: 'lucky-77', round_started_at: started,
    });
    expect(result.plan_reservation).toBeUndefined();
    expect(prisma.houseOutcomePlan.findFirst).not.toHaveBeenCalled();
  });
});
