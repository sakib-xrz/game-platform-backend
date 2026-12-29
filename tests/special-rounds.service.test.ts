import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  configFindMany: vi.fn(),
  configUpsert: vi.fn(),
  limitFindUnique: vi.fn(),
  limitUpsert: vi.fn(),
  globalFindUnique: vi.fn(),
  globalUpsert: vi.fn(),
  specialsToday: 0,
  triggerFindFirst: vi.fn(),
  triggerUpdateMany: vi.fn(),
  triggerCreate: vi.fn(),
  triggerFindMany: vi.fn(),
  statFindMany: vi.fn(),
  queryRaw: vi.fn(),
  writeAdminAudit: vi.fn(),
  roll: vi.fn(),
  config: {
    node_env: 'test',
    special_rounds: {
      max_expected_per_day: 48,
      default_max_real_players: 3,
      max_real_players_limit: 100,
      default_max_specials_per_day: 2,
      max_specials_per_day_limit: 48,
      rtp_warning_pct: 2,
      cycle_sample_rounds: 300,
      cycle_min_samples: 20,
      cycle_cache_ms: 600_000,
      manual_trigger_enabled: true,
    },
  },
}));

vi.mock('@/config', () => ({ default: mocks.config }));
vi.mock('@/modules/admin/admin.services', () => ({ writeAdminAudit: mocks.writeAdminAudit }));
vi.mock('@/utils/crypto-rng', () => ({ secureRandomBigIntBelow: mocks.roll }));
vi.mock('@/lib/prisma', () => {
  const client = {
    specialRoundConfig: { findMany: mocks.configFindMany, upsert: mocks.configUpsert },
    specialRoundGameSetting: { findUnique: mocks.limitFindUnique, upsert: mocks.limitUpsert },
    specialRoundGlobalSetting: { findUnique: mocks.globalFindUnique, upsert: mocks.globalUpsert },
    specialRoundManualTrigger: {
      findFirst: mocks.triggerFindFirst,
      updateMany: mocks.triggerUpdateMany,
      create: mocks.triggerCreate,
      findMany: mocks.triggerFindMany,
    },
    houseSpecialRoundDailyStat: { findMany: mocks.statFindMany },
    $queryRaw: mocks.queryRaw,
    $transaction: (fn: (tx: unknown) => unknown) => fn(client),
  };
  return { default: client };
});

import {
  claimSpecialTrigger,
  clearSpecialRoundCycleCache,
  decideSpecialRound,
  describeSpecialSettings,
  loadSpecialSettings,
  triggerSpecialRound,
  updateSpecialSettings,
  validateSpecialSettings,
  validateSpecialPlayerLimit,
  validateSpecialDailyCap,
  loadSpecialPlayerLimit,
  loadSpecialGlobalEnabled,
  updateSpecialGlobalSwitch,
  type SpecialOption,
} from '@/modules/special-rounds/special-round.service';
import { PPB } from '@/modules/special-rounds/special-round.engine';

const opt = (id: string, code: string, mult: bigint, order: number): SpecialOption => ({
  id, code, name: code, display_order: order, payout_numerator: mult, payout_denominator: 1n,
});
const GREEDY_OPTIONS = [
  opt('g1', 'HOT_DOG', 10n, 1), opt('g2', 'KEBAB', 15n, 2), opt('g3', 'HAM', 25n, 3), opt('g4', 'STEAK', 45n, 4),
  opt('g5', 'CARROT', 5n, 5), opt('g6', 'CORN', 5n, 6), opt('g7', 'CABBAGE', 5n, 7), opt('g8', 'TOMATO', 5n, 8),
];
const MONK_OPTIONS = [
  opt('m1', 'FALCON', 50n, 1), opt('m2', 'TIGER', 24n, 2), opt('m3', 'PANDA', 14n, 3), opt('m4', 'LION', 10n, 4),
  opt('m5', 'SHARK', 9n, 5), opt('m6', 'DRAGON', 7n, 6), opt('m7', 'CROWN', 5n, 7), opt('m8', 'DIAMOND', 3n, 8),
];

/** Round starts every 64 s → 1350 rounds per day. */
const cycleRows = () => Array.from({ length: 100 }, (_, index) => ({ ms: index * 64_000 }));
const setRoundsPerDay = () => {
  mocks.queryRaw.mockImplementation(async (query: { strings?: string[] }) => {
    const text = (query.strings ?? []).join('?');
    if (text.includes('EXTRACT(EPOCH')) return cycleRows();
    if (text.includes('cycle_ms')) return [{ cycle_ms: 63_000 }];
    if (text.includes('COUNT(*)::int AS count')) return [{ count: mocks.specialsToday }];
    if (text.includes('o.payout_numerator')) return GREEDY_OPTIONS;
    return [];
  });
};
const rollValue = (value: number) => mocks.roll.mockReturnValue({ value: BigInt(value), entropy_digest: 'digest' });

beforeEach(() => {
  vi.clearAllMocks();
  clearSpecialRoundCycleCache();
  mocks.config.special_rounds.manual_trigger_enabled = true;
  mocks.configFindMany.mockResolvedValue([]);
  mocks.limitFindUnique.mockResolvedValue(null);
  mocks.globalFindUnique.mockResolvedValue(null);
  mocks.specialsToday = 0;
  mocks.triggerFindFirst.mockResolvedValue(null);
  setRoundsPerDay();
});

describe('settings: defaults and per-game separation', () => {
  it('missing rows mean the defaults: 1 per day, Greedy 4/4 and Monk Wheel 7/1', async () => {
    const greedy = await loadSpecialSettings('greedy');
    expect(greedy.map((item) => [item.special_type, item.expected_per_day, item.option_codes.length, item.is_default])).toEqual([
      ['SALAD', 1, 4, true],
      ['PIZZA', 1, 4, true],
    ]);
    const monk = await loadSpecialSettings('greedy-classic');
    expect(monk.map((item) => [item.special_type, item.option_codes])).toEqual([
      ['FRUITS', ['FALCON', 'TIGER', 'PANDA', 'LION', 'SHARK', 'DRAGON', 'CROWN']],
      ['JACKPOT', ['DIAMOND']],
    ]);
  });

  it('reads only its own game rows', async () => {
    mocks.configFindMany.mockResolvedValue([{ special_type: 'PIZZA', expected_per_day: 0.5, option_codes: ['STEAK'], updated_at: new Date(), updated_by: 'admin' }]);
    const greedy = await loadSpecialSettings('greedy');
    expect(mocks.configFindMany).toHaveBeenCalledWith({ where: { game_code: 'greedy' } });
    expect(greedy[1]).toMatchObject({ special_type: 'PIZZA', expected_per_day: 0.5, option_codes: ['STEAK'], is_default: false });
    expect(greedy[0]).toMatchObject({ special_type: 'SALAD', is_default: true });
  });
});

describe('validation (counts and group membership)', () => {
  const valid = [
    { special_type: 'SALAD', expected_per_day: 1, option_codes: ['TOMATO', 'CABBAGE', 'CORN', 'CARROT'] },
    { special_type: 'PIZZA', expected_per_day: 0.5, option_codes: ['HOT_DOG', 'KEBAB', 'HAM', 'STEAK'] },
  ];
  it('accepts fractional averages and 0 = off', () => {
    expect(validateSpecialSettings('greedy', valid, GREEDY_OPTIONS, 1350)).toEqual([]);
    expect(validateSpecialSettings('greedy', [{ ...valid[0]!, expected_per_day: 0, option_codes: [] }, valid[1]!], GREEDY_OPTIONS, 1350)).toEqual([]);
  });

  it('rejects negative, too high and more than 2 decimals', () => {
    expect(validateSpecialSettings('greedy', [{ ...valid[0]!, expected_per_day: -1 }, valid[1]!], GREEDY_OPTIONS, 1350)).toHaveLength(1);
    expect(validateSpecialSettings('greedy', [{ ...valid[0]!, expected_per_day: 49 }, valid[1]!], GREEDY_OPTIONS, 1350)).toHaveLength(1);
    expect(validateSpecialSettings('greedy', [{ ...valid[0]!, expected_per_day: 1.234 }, valid[1]!], GREEDY_OPTIONS, 1350)).toHaveLength(1);
  });

  it('a group cannot be empty while its average is above 0; codes must exist and be unique', () => {
    expect(validateSpecialSettings('greedy', [{ ...valid[0]!, option_codes: [] }, valid[1]!], GREEDY_OPTIONS, 1350)[0]).toContain('অন্তত একটি অপশন');
    expect(validateSpecialSettings('greedy', [{ ...valid[0]!, option_codes: ['PIZZA_SLICE'] }, valid[1]!], GREEDY_OPTIONS, 1350)[0]).toContain('অজানা অপশন');
    expect(validateSpecialSettings('greedy', [{ ...valid[0]!, option_codes: ['CORN', 'CORN'] }, valid[1]!], GREEDY_OPTIONS, 1350)[0]).toContain('দুইবার');
  });

  it('a Greedy type is rejected for Monk Wheel (games are separate)', () => {
    const errors = validateSpecialSettings('greedy-classic', valid, MONK_OPTIONS, 2150);
    expect(errors.some((error) => error.includes('অজানা স্পেশাল টাইপ'))).toBe(true);
  });

  it('rejects settings whose chances add up to more than 100% per round', () => {
    const errors = validateSpecialSettings('greedy', [{ ...valid[0]!, expected_per_day: 40 }, { ...valid[1]!, expected_per_day: 40 }], GREEDY_OPTIONS, 50);
    expect(errors.some((error) => error.includes('১০০%'))).toBe(true);
  });

  it('shows per-round % and the added return per option, with a warning over the threshold', () => {
    const described = describeSpecialSettings('greedy', valid, GREEDY_OPTIONS, 1350);
    expect(described[0]!.per_round_pct).toBeCloseTo(100 / 1350, 5);
    expect(described[0]!.one_in_rounds).toBe(1350);
    expect(described[1]!.group.find((item) => item.code === 'STEAK')!.added_rtp_pct).toBeCloseTo(0.5 / 1350 * 45 * 100, 2);
    const full = describeSpecialSettings('greedy', [valid[0]!, { ...valid[1]!, expected_per_day: 1 }], GREEDY_OPTIONS, 1350);
    expect(full[1]!.warning).toBe(true); // 3.33% on Grilled steak
    expect(full[0]!.warning).toBe(false); // 0.37% on the 5x options
  });
});

describe('the per-round decision', () => {
  it('draws once per round; a roll below p picks the first type and fixes its group', async () => {
    rollValue(0);
    const decision = await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 });
    expect(decision).toMatchObject({ special_type: 'SALAD', source: 'random', option_ids: ['g5', 'g6', 'g7', 'g8'] });
    expect(decision!.probability_ppb).toBe(Math.round(PPB / 1350));
    expect(mocks.roll).toHaveBeenCalledTimes(1);
  });

  it('the second band picks the second type; above both is a normal round', async () => {
    const p = Math.round(PPB / 1350);
    rollValue(p);
    expect((await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 }))?.special_type).toBe('PIZZA');
    rollValue(2 * p);
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r2', options: GREEDY_OPTIONS, real_player_count: 1 })).toBeNull();
  });

  it('a mid-day change applies from the very next round (settings are read every round)', async () => {
    rollValue(0);
    expect((await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 }))?.special_type).toBe('SALAD');
    mocks.configFindMany.mockResolvedValue([
      { special_type: 'SALAD', expected_per_day: 0, option_codes: [], updated_at: new Date(), updated_by: 'a' },
      { special_type: 'PIZZA', expected_per_day: 0, option_codes: ['STEAK'], updated_at: new Date(), updated_by: 'a' },
    ]);
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r2', options: GREEDY_OPTIONS, real_player_count: 1 })).toBeNull();
    expect(mocks.roll).toHaveBeenCalledTimes(1); // all off: no draw at all
  });

  it('an edited group applies to the next special only', async () => {
    mocks.configFindMany.mockResolvedValue([
      { special_type: 'SALAD', expected_per_day: 1, option_codes: ['TOMATO'], updated_at: new Date(), updated_by: 'a' },
    ]);
    rollValue(0);
    const decision = await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 });
    expect(decision?.option_ids).toEqual(['g8']);
  });

  it('a group whose options are missing from the round config plays a normal round', async () => {
    mocks.configFindMany.mockResolvedValue([
      { special_type: 'SALAD', expected_per_day: 1, option_codes: ['TOMATO'], updated_at: new Date(), updated_by: 'a' },
    ]);
    rollValue(0);
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS.slice(0, 4), real_player_count: 1 })).toBeNull();
  });

  it('Monk Wheel Jackpot fixes ONLY Monkey Crown Gem as the winner', async () => {
    const p = Math.round(PPB / 1350);
    rollValue(p); // second band = JACKPOT
    const decision = await decideSpecialRound({ game_code: 'greedy-classic', round_id: 'm', options: MONK_OPTIONS, real_player_count: 1 });
    expect(decision).toMatchObject({ special_type: 'JACKPOT', option_ids: ['m8'] });
  });

  it('a manual trigger makes the next round that special; it is ignored when triggers are off', async () => {
    mocks.triggerFindFirst.mockResolvedValue({ id: 't1', special_type: 'PIZZA' });
    rollValue(PPB - 1);
    const decision = await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 });
    expect(decision).toMatchObject({ special_type: 'PIZZA', source: 'manual', trigger_id: 't1', option_ids: ['g1', 'g2', 'g3', 'g4'] });

    mocks.config.special_rounds.manual_trigger_enabled = false;
    mocks.triggerFindFirst.mockClear();
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r2', options: GREEDY_OPTIONS, real_player_count: 1 })).toBeNull();
    expect(mocks.triggerFindFirst).not.toHaveBeenCalled();
  });

  it('a trigger is consumed by exactly one round (a racing second claim fails and retries)', async () => {
    const decision = { special_type: 'PIZZA', option_ids: ['g4'], probability_ppb: PPB, source: 'manual' as const, trigger_id: 't1', entropy_digest: 'd' };
    mocks.triggerUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(claimSpecialTrigger({ specialRoundManualTrigger: { updateMany: mocks.triggerUpdateMany } } as never, decision, 'round-a')).resolves.toBeUndefined();
    await expect(claimSpecialTrigger({ specialRoundManualTrigger: { updateMany: mocks.triggerUpdateMany } } as never, decision, 'round-b')).rejects.toThrow();
    expect(mocks.triggerUpdateMany).toHaveBeenCalledWith({ where: { id: 't1', consumed_round_id: null }, data: expect.objectContaining({ consumed_round_id: 'round-a' }) });
  });
});

describe('real-player limit: specials only when few real players bet', () => {
  it('missing row = default 3; a saved row overrides it per game', async () => {
    expect(await loadSpecialPlayerLimit('greedy')).toMatchObject({ max_real_players: 3, is_default: true });
    mocks.limitFindUnique.mockResolvedValue({ game_code: 'greedy-classic', max_real_players: 2, updated_at: new Date(), updated_by: 'a' });
    expect(await loadSpecialPlayerLimit('greedy-classic')).toMatchObject({ max_real_players: 2, is_default: false });
    expect(mocks.limitFindUnique).toHaveBeenLastCalledWith({ where: { game_code: 'greedy-classic' } });
  });

  it('at or under the limit the round can be special; over it no special is drawn', async () => {
    rollValue(0); // a roll that would always land on SALAD
    for (const count of [0, 1, 2, 3]) {
      expect((await decideSpecialRound({ game_code: 'greedy', round_id: `r${count}`, options: GREEDY_OPTIONS, real_player_count: count }))?.special_type).toBe('SALAD');
    }
    mocks.roll.mockClear();
    for (const count of [4, 6, 7]) {
      expect(await decideSpecialRound({ game_code: 'greedy', round_id: `x${count}`, options: GREEDY_OPTIONS, real_player_count: count })).toBeNull();
    }
    expect(mocks.roll).not.toHaveBeenCalled(); // no draw at all
  });

  it('an admin limit applies from the next round (0 = only rounds without real players)', async () => {
    rollValue(0);
    mocks.limitFindUnique.mockResolvedValue({ game_code: 'greedy', max_real_players: 0, updated_at: new Date(), updated_by: 'a' });
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 })).toBeNull();
    expect((await decideSpecialRound({ game_code: 'greedy', round_id: 'r2', options: GREEDY_OPTIONS, real_player_count: 0 }))?.special_type).toBe('SALAD');
    mocks.limitFindUnique.mockResolvedValue({ game_code: 'greedy', max_real_players: 6, updated_at: new Date(), updated_by: 'a' });
    expect((await decideSpecialRound({ game_code: 'greedy', round_id: 'r3', options: GREEDY_OPTIONS, real_player_count: 6 }))?.special_type).toBe('SALAD');
  });

  it('validation: whole numbers from 0 to the configured maximum', () => {
    expect(validateSpecialPlayerLimit(0)).toBeNull();
    expect(validateSpecialPlayerLimit(3)).toBeNull();
    expect(validateSpecialPlayerLimit(-1)).not.toBeNull();
    expect(validateSpecialPlayerLimit(2.5)).not.toBeNull();
    expect(validateSpecialPlayerLimit(101)).not.toBeNull();
  });
});

describe('hard daily cap: never more specials per day than the admin allows', () => {
  it('default cap 2: the third special of the day is never drawn', async () => {
    rollValue(0);
    expect(await loadSpecialPlayerLimit('greedy')).toMatchObject({ max_specials_per_day: 2 });
    mocks.specialsToday = 1;
    expect((await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 }))?.special_type).toBe('SALAD');
    mocks.specialsToday = 2;
    mocks.roll.mockClear();
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r2', options: GREEDY_OPTIONS, real_player_count: 1 })).toBeNull();
    expect(mocks.roll).not.toHaveBeenCalled();
  });

  it('admin cap applies per game; 0 = no specials; null column = default', async () => {
    rollValue(0);
    mocks.limitFindUnique.mockResolvedValue({ game_code: 'greedy', max_real_players: 3, max_specials_per_day: 1, updated_at: new Date(), updated_by: 'a' });
    mocks.specialsToday = 1;
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 0 })).toBeNull();
    mocks.specialsToday = 0;
    expect((await decideSpecialRound({ game_code: 'greedy', round_id: 'r2', options: GREEDY_OPTIONS, real_player_count: 0 }))?.special_type).toBe('SALAD');
    mocks.limitFindUnique.mockResolvedValue({ game_code: 'greedy', max_real_players: 3, max_specials_per_day: 0, updated_at: new Date(), updated_by: 'a' });
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r3', options: GREEDY_OPTIONS, real_player_count: 0 })).toBeNull();
    mocks.limitFindUnique.mockResolvedValue({ game_code: 'greedy', max_real_players: 3, max_specials_per_day: null, updated_at: new Date(), updated_by: 'a' });
    expect(await loadSpecialPlayerLimit('greedy')).toMatchObject({ max_specials_per_day: 2, is_default: false });
  });

  it('validation: whole numbers from 0 to the configured maximum', () => {
    expect(validateSpecialDailyCap(0)).toBeNull();
    expect(validateSpecialDailyCap(2)).toBeNull();
    expect(validateSpecialDailyCap(-1)).not.toBeNull();
    expect(validateSpecialDailyCap(1.5)).not.toBeNull();
    expect(validateSpecialDailyCap(49)).not.toBeNull();
  });
});

describe('admin changes are audited', () => {
  const context = { admin_user_id: 'admin-1', actor_role: 'game_operator' as never, request_id: 'req' };

  it('saving writes both types and an audit entry with old → new values', async () => {
    mocks.triggerFindMany.mockResolvedValue([]);
    mocks.statFindMany.mockResolvedValue([]);
    await updateSpecialSettings('greedy', {
      types: [
        { special_type: 'SALAD', expected_per_day: 2, option_codes: ['TOMATO', 'CABBAGE', 'CORN', 'CARROT'] },
        { special_type: 'PIZZA', expected_per_day: 1, option_codes: ['HOT_DOG', 'KEBAB', 'HAM'] },
      ],
      max_real_players: 2,
      reason: 'test change',
    }, context);
    expect(mocks.configUpsert).toHaveBeenCalledTimes(2);
    expect(mocks.limitUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { game_code: 'greedy' }, update: expect.objectContaining({ max_real_players: 2, max_specials_per_day: 2 }) }));
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ admin_user_id: 'admin-1', outcome: 'success' }), expect.objectContaining({
      action: 'special_round.config.updated',
      entity_type: 'special_round_config',
      entity_id: 'greedy',
      old_values: expect.objectContaining({ max_real_players: 3, types: expect.arrayContaining([expect.objectContaining({ special_type: 'SALAD', expected_per_day: 1 })]) }),
      new_values: expect.objectContaining({ max_real_players: 2, reason: 'test change', types: expect.arrayContaining([expect.objectContaining({ special_type: 'PIZZA', option_codes: ['HOT_DOG', 'KEBAB', 'HAM'] })]) }),
    }));
  });

  it('saving without a limit keeps the current limit and writes no limit row', async () => {
    mocks.triggerFindMany.mockResolvedValue([]);
    mocks.statFindMany.mockResolvedValue([]);
    await updateSpecialSettings('greedy', {
      types: [
        { special_type: 'SALAD', expected_per_day: 1, option_codes: ['TOMATO'] },
        { special_type: 'PIZZA', expected_per_day: 1, option_codes: ['HAM'] },
      ],
      reason: 'no limit change',
    }, context);
    expect(mocks.limitUpsert).not.toHaveBeenCalled();
  });

  it('an invalid player limit is refused and nothing is written', async () => {
    await expect(updateSpecialSettings('greedy', {
      types: [
        { special_type: 'SALAD', expected_per_day: 1, option_codes: ['TOMATO'] },
        { special_type: 'PIZZA', expected_per_day: 1, option_codes: ['HAM'] },
      ],
      max_real_players: -2,
      reason: 'bad limit',
    }, context)).rejects.toThrow();
    expect(mocks.limitUpsert).not.toHaveBeenCalled();
    expect(mocks.writeAdminAudit).not.toHaveBeenCalled();
  });

  it('invalid settings are refused and nothing is written', async () => {
    await expect(updateSpecialSettings('greedy', {
      types: [
        { special_type: 'SALAD', expected_per_day: 1, option_codes: [] },
        { special_type: 'PIZZA', expected_per_day: 1, option_codes: ['STEAK'] },
      ],
      reason: 'bad',
    }, context)).rejects.toThrow();
    expect(mocks.configUpsert).not.toHaveBeenCalled();
    expect(mocks.writeAdminAudit).not.toHaveBeenCalled();
  });

  it('manual trigger: super admin only, off when disabled, audited', async () => {
    await expect(triggerSpecialRound('greedy', { special_type: 'SALAD', reason: 'demo' }, context)).rejects.toThrow('super admin');
    mocks.triggerCreate.mockResolvedValue({ id: 't9', special_type: 'SALAD', created_at: new Date() });
    await triggerSpecialRound('greedy', { special_type: 'SALAD', reason: 'demo' }, { ...context, actor_role: 'super_admin' as never });
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ action: 'special_round.manual_trigger' }));
    await expect(triggerSpecialRound('greedy', { special_type: 'JACKPOT', reason: 'demo' }, { ...context, actor_role: 'super_admin' as never })).rejects.toThrow('Unknown special type');
    mocks.config.special_rounds.manual_trigger_enabled = false;
    await expect(triggerSpecialRound('greedy', { special_type: 'SALAD', reason: 'demo' }, { ...context, actor_role: 'super_admin' as never })).rejects.toThrow('switched off');
  });
});

describe('central on/off switch (all games)', () => {
  it('no row means on; off stops every game, manual triggers included', async () => {
    expect(await loadSpecialGlobalEnabled(true)).toBe(true);
    mocks.globalFindUnique.mockResolvedValue({ id: 'global', enabled: false });
    clearSpecialRoundCycleCache();
    rollValue(0);
    mocks.triggerFindFirst.mockResolvedValue({ id: 't1', special_type: 'SALAD' });
    expect(await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 0 })).toBeNull();
    expect(await decideSpecialRound({ game_code: 'greedy-classic', round_id: 'm1', options: MONK_OPTIONS, real_player_count: 0 })).toBeNull();
    expect(mocks.roll).not.toHaveBeenCalled();
  });

  it('turning it back on lets specials draw again', async () => {
    mocks.globalFindUnique.mockResolvedValue({ id: 'global', enabled: true });
    rollValue(0);
    expect((await decideSpecialRound({ game_code: 'greedy', round_id: 'r1', options: GREEDY_OPTIONS, real_player_count: 1 }))?.special_type).toBe('SALAD');
  });

  it('saving the switch upserts the one row and writes an audit entry', async () => {
    mocks.globalFindUnique.mockResolvedValueOnce({ id: 'global', enabled: true }).mockResolvedValue({ id: 'global', enabled: false });
    const result = await updateSpecialGlobalSwitch({ enabled: false, reason: 'month end' }, { admin_user_id: 'a1' } as never);
    expect(mocks.globalUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'global' }, update: { enabled: false, updated_by: 'a1' } }));
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ action: 'special_round.global.disabled', old_values: { enabled: true }, new_values: { enabled: false, reason: 'month end' } }),
    );
    expect(result.enabled).toBe(false);
  });
});
