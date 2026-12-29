/**
 * The one special-round engine used by both Greedy and Monk Wheel workers and
 * by the admin panel. Every round draws independently with the same per-round
 * chance; nothing is scheduled ahead, so there is no upcoming schedule to
 * leak and a late-day round is exactly as likely to be special as an early one.
 */
import httpStatus from 'http-status';
import { AdminRole, Prisma } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import config from '@/config';
import prisma from '@/lib/prisma';
import { writeAdminAudit, type AdminAuditContext } from '@/modules/admin/admin.services';
import { getLeaderboardDayWindow } from '@/modules/leaderboard/daily-leaderboard.helpers';
import { businessDateString, shiftDateString } from '@/utils/business-date';
import { secureRandomBigIntBelow } from '@/utils/crypto-rng';
import { logger } from '@/utils/logger';
import {
  DEFAULT_EXPECTED_PER_DAY,
  SPECIAL_ROUND_GAMES,
  type SpecialRoundGameCode,
  type SpecialTypeDefinition,
} from './special-round.definitions';
import {
  PPB,
  addedRtpPct,
  drawSpecialType,
  estimateRoundsPerDay,
  perRoundProbabilityPpb,
  specialEntropyDigest,
  type RoundsPerDayEstimate,
} from './special-round.engine';
import { loadSpecialStatsByType } from './special-round.stats';

type Db = Prisma.TransactionClient | typeof prisma;

const TABLES: Record<SpecialRoundGameCode, { rounds: string; results: string; configs: string; options: string; runtime: string }> = {
  greedy: {
    rounds: 'greedy_rounds',
    results: 'greedy_round_results',
    configs: 'greedy_config_versions',
    options: 'greedy_option_versions',
    runtime: 'greedy_runtime_state',
  },
  'greedy-classic': {
    rounds: 'greedy_classic_rounds',
    results: 'greedy_classic_round_results',
    configs: 'greedy_classic_config_versions',
    options: 'greedy_classic_option_versions',
    runtime: 'greedy_classic_runtime_state',
  },
};
const t = (game_code: SpecialRoundGameCode, key: keyof (typeof TABLES)['greedy']) => Prisma.raw(TABLES[game_code][key]);

export const SPECIAL_ROUND_AUDIT_ENTITY = 'special_round_config';

/** Central on/off switch for special rounds in every game (one row, id 'global'). */
export const SPECIAL_ROUND_GLOBAL_ID = 'global';
const SPECIAL_ROUND_GLOBAL_AUDIT_ENTITY = 'special_round_global';
const GLOBAL_SWITCH_TTL_MS = 5_000;
let global_switch_cache: { at: number; enabled: boolean } | null = null;

const isMissingTable = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2021' || error.code === 'P2022');

/** Whether special rounds may be drawn at all. No row (or no table yet) = on. */
export const loadSpecialGlobalEnabled = async (fresh = false): Promise<boolean> => {
  if (!fresh && global_switch_cache && Date.now() - global_switch_cache.at < GLOBAL_SWITCH_TTL_MS) return global_switch_cache.enabled;
  try {
    const row = await prisma.specialRoundGlobalSetting.findUnique({ where: { id: SPECIAL_ROUND_GLOBAL_ID } });
    const enabled = row?.enabled ?? true;
    global_switch_cache = { at: Date.now(), enabled };
    return enabled;
  } catch (error) {
    if (isMissingTable(error)) return true;
    throw error;
  }
};

export const getSpecialGlobalSwitch = async () => {
  const row = await prisma.specialRoundGlobalSetting.findUnique({ where: { id: SPECIAL_ROUND_GLOBAL_ID } });
  return { enabled: row?.enabled ?? true, updated_at: row?.updated_at ?? null, updated_by: row?.updated_by ?? null };
};

export const updateSpecialGlobalSwitch = async (body: { enabled: boolean; reason: string }, context: AdminAuditContext) => {
  if (!context.admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');
  await prisma.$transaction(async (tx) => {
    const previous = await tx.specialRoundGlobalSetting.findUnique({ where: { id: SPECIAL_ROUND_GLOBAL_ID } });
    const data = { enabled: body.enabled, updated_by: context.admin_user_id };
    await tx.specialRoundGlobalSetting.upsert({ where: { id: SPECIAL_ROUND_GLOBAL_ID }, create: { id: SPECIAL_ROUND_GLOBAL_ID, ...data }, update: data });
    await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
      action: body.enabled ? 'special_round.global.enabled' : 'special_round.global.disabled',
      entity_type: SPECIAL_ROUND_GLOBAL_AUDIT_ENTITY,
      entity_id: SPECIAL_ROUND_GLOBAL_ID,
      old_values: { enabled: previous?.enabled ?? true },
      new_values: { enabled: body.enabled, reason: body.reason },
    });
  });
  global_switch_cache = null;
  return getSpecialGlobalSwitch();
};

// ---------------------------------------------------------------------------
// Settings

export type SpecialTypeSetting = {
  special_type: string;
  expected_per_day: number;
  option_codes: string[];
  is_default: boolean;
  updated_at: Date | null;
  updated_by: string | null;
};

const defaultSetting = (definition: SpecialTypeDefinition): SpecialTypeSetting => ({
  special_type: definition.type,
  expected_per_day: DEFAULT_EXPECTED_PER_DAY,
  option_codes: [...definition.default_option_codes],
  is_default: true,
  updated_at: null,
  updated_by: null,
});

/** Both types of a game, in definition order; a missing row means the defaults. */
export const loadSpecialSettings = async (game_code: SpecialRoundGameCode, db: Db = prisma): Promise<SpecialTypeSetting[]> => {
  const rows = await db.specialRoundConfig.findMany({ where: { game_code } });
  return SPECIAL_ROUND_GAMES[game_code].types.map((definition) => {
    const row = rows.find((item) => item.special_type === definition.type);
    if (!row) return defaultSetting(definition);
    return {
      special_type: row.special_type,
      expected_per_day: row.expected_per_day,
      option_codes: [...row.option_codes],
      is_default: false,
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    };
  });
};

// ---------------------------------------------------------------------------
// Real-player limit (per game)

export type SpecialPlayerLimit = {
  /** A special round is drawn only when at most this many real players bet. */
  max_real_players: number;
  /** Hard cap: at most this many special rounds (all types) per Dhaka day. */
  max_specials_per_day: number;
  is_default: boolean;
  updated_at: Date | null;
  updated_by: string | null;
};

export const loadSpecialPlayerLimit = async (game_code: SpecialRoundGameCode, db: Db = prisma): Promise<SpecialPlayerLimit> => {
  const row = await db.specialRoundGameSetting.findUnique({ where: { game_code } });
  if (!row) {
    return {
      max_real_players: Math.floor(config.special_rounds.default_max_real_players),
      max_specials_per_day: defaultDailyCap(),
      is_default: true,
      updated_at: null,
      updated_by: null,
    };
  }
  return {
    max_real_players: row.max_real_players,
    max_specials_per_day: row.max_specials_per_day ?? defaultDailyCap(),
    is_default: false, updated_at: row.updated_at, updated_by: row.updated_by };
};

const defaultDailyCap = (): number => Math.floor(config.special_rounds.default_max_specials_per_day);

/** Special rounds (all types, manual included) already drawn in this Dhaka day. */
export const countSpecialsToday = async (game_code: SpecialRoundGameCode, now = new Date()): Promise<number> => {
  const window = getLeaderboardDayWindow('today', now);
  const rows = await prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`
    SELECT COUNT(*)::int AS count
    FROM ${t(game_code, 'results')} res
    JOIN ${t(game_code, 'rounds')} r ON r.id = res.round_id
    JOIN games g ON g.id = r.game_id
    WHERE g.code = ${SPECIAL_ROUND_GAMES[game_code].db_game_code}
      AND res.special_type IS NOT NULL
      AND r.created_at >= ${window.from} AND r.created_at < ${window.to}
      AND r.status <> 'cancelled'`);
  return Number(rows[0]?.count ?? 0);
};

/** Validation error in Bengali, or null when the daily cap can be saved. */
export const validateSpecialDailyCap = (value: unknown): string | null => {
  const max = config.special_rounds.max_specials_per_day_limit;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    return `দিনে সর্বোচ্চ স্পেশাল ০ থেকে ${max} এর মধ্যে একটি পূর্ণ সংখ্যা হতে হবে`;
  }
  return null;
};

/** Validation error in Bengali, or null when the limit can be saved. */
export const validateSpecialPlayerLimit = (value: unknown): string | null => {
  const max = config.special_rounds.max_real_players_limit;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    return `আসল প্লেয়ারের সীমা ০ থেকে ${max} এর মধ্যে একটি পূর্ণ সংখ্যা হতে হবে`;
  }
  return null;
};

// ---------------------------------------------------------------------------
// Options and round cycle

export type SpecialOption = {
  id: string;
  code: string;
  name: string;
  display_order: number;
  payout_numerator: bigint;
  payout_denominator: bigint;
};

/** Enabled options of the game's active (published) config. */
export const loadActiveOptions = async (game_code: SpecialRoundGameCode, db: Db = prisma): Promise<SpecialOption[]> =>
  db.$queryRaw<SpecialOption[]>(Prisma.sql`
    SELECT o.id, o.code, o.name, o.display_order, o.payout_numerator, o.payout_denominator
    FROM games g
    JOIN ${t(game_code, 'runtime')} rs ON rs.game_id = g.id
    JOIN ${t(game_code, 'options')} o ON o.config_version_id = rs.active_config_version_id
    WHERE g.code = ${SPECIAL_ROUND_GAMES[game_code].db_game_code} AND o.is_enabled = true
    ORDER BY o.display_order ASC`);

const cycleCache = new Map<SpecialRoundGameCode, { at: number; value: RoundsPerDayEstimate }>();

/** Clears the measured cycle (tests, or after a config with new durations is published). */
export const clearSpecialRoundCycleCache = (): void => {
  cycleCache.clear();
  global_switch_cache = null;
};

/**
 * Rounds per day from the game's real cycle (median gap between recent round
 * starts), or from the active config's phase durations when history is short.
 */
export const getRoundsPerDay = async (game_code: SpecialRoundGameCode, now = Date.now()): Promise<RoundsPerDayEstimate> => {
  const cached = cycleCache.get(game_code);
  if (cached && now - cached.at < config.special_rounds.cycle_cache_ms) return cached.value;
  const db_code = SPECIAL_ROUND_GAMES[game_code].db_game_code;
  const [starts, durations] = await Promise.all([
    prisma.$queryRaw<Array<{ ms: number }>>(Prisma.sql`
      SELECT (EXTRACT(EPOCH FROM r.created_at) * 1000)::float8 AS ms
      FROM ${t(game_code, 'rounds')} r JOIN games g ON g.id = r.game_id
      WHERE g.code = ${db_code}
      ORDER BY r.round_number DESC
      LIMIT ${config.special_rounds.cycle_sample_rounds}`),
    prisma.$queryRaw<Array<{ cycle_ms: number }>>(Prisma.sql`
      SELECT (c.betting_duration_ms + c.lock_duration_ms + c.drawing_duration_ms + c.result_duration_ms)::int AS cycle_ms
      FROM games g
      JOIN ${t(game_code, 'runtime')} rs ON rs.game_id = g.id
      JOIN ${t(game_code, 'configs')} c ON c.id = rs.active_config_version_id
      WHERE g.code = ${db_code}`),
  ]);
  const value = estimateRoundsPerDay(
    starts.map((row) => Number(row.ms)),
    Number(durations[0]?.cycle_ms ?? 0),
    config.special_rounds.cycle_min_samples,
  );
  cycleCache.set(game_code, { at: now, value });
  return value;
};

// ---------------------------------------------------------------------------
// The per-round decision (worker)

export type SpecialDecision = {
  special_type: string;
  /** Option version ids of the winning group, fixed for this round. */
  option_ids: string[];
  probability_ppb: number;
  source: 'random' | 'manual';
  trigger_id: string | null;
  entropy_digest: string;
};

const groupOptionIds = (options: readonly Pick<SpecialOption, 'id' | 'code'>[], codes: readonly string[]): string[] => {
  const wanted = new Set(codes);
  return options.filter((option) => wanted.has(option.code)).map((option) => option.id);
};

/**
 * Decide whether this round is special. Settings are read fresh every round,
 * so an admin change applies from the next round. Normal rounds return null
 * and then go through the usual result selection untouched.
 */
export const decideSpecialRound = async (input: {
  game_code: SpecialRoundGameCode;
  round_id: string;
  options: readonly Pick<SpecialOption, 'id' | 'code'>[];
  /** Distinct real (non-bot) players who bet in this round. */
  real_player_count: number;
}): Promise<SpecialDecision | null> => {
  const { game_code, round_id, options, real_player_count } = input;

  // Central switch (admin, all games): off = every round is a normal round.
  if (!(await loadSpecialGlobalEnabled())) return null;

  if (config.special_rounds.manual_trigger_enabled) {
    const trigger = await prisma.specialRoundManualTrigger.findFirst({
      where: { game_code, consumed_round_id: null },
      orderBy: { created_at: 'asc' },
    });
    if (trigger) {
      const settings = await loadSpecialSettings(game_code);
      const setting = settings.find((item) => item.special_type === trigger.special_type);
      const option_ids = setting ? groupOptionIds(options, setting.option_codes) : [];
      if (option_ids.length) {
        const roll = secureRandomBigIntBelow(BigInt(PPB));
        return {
          special_type: trigger.special_type,
          option_ids,
          probability_ppb: PPB,
          source: 'manual',
          trigger_id: trigger.id,
          entropy_digest: specialEntropyDigest({ round_id, special_type: trigger.special_type, probability_ppb: PPB, roll_entropy_digest: roll.entropy_digest, source: 'manual' }),
        };
      }
      logger.warn('special_round_manual_trigger_skipped', { game_code, special_type: trigger.special_type, reason: 'empty group' });
    }
  }

  const [settings, player_limit] = await Promise.all([loadSpecialSettings(game_code), loadSpecialPlayerLimit(game_code)]);
  if (!settings.some((item) => item.expected_per_day > 0)) return null;
  // Too many real players in this round: no special draw, a normal round.
  if (real_player_count > player_limit.max_real_players) return null;
  // Hard daily cap (all types together): once reached, no more specials today.
  if (player_limit.max_specials_per_day <= 0) return null;
  if ((await countSpecialsToday(game_code)) >= player_limit.max_specials_per_day) return null;
  const { rounds_per_day } = await getRoundsPerDay(game_code);
  const chances = settings.map((item) => ({
    type: item.special_type,
    probability_ppb: perRoundProbabilityPpb(item.expected_per_day, rounds_per_day),
  }));
  if (chances.reduce((sum, item) => sum + item.probability_ppb, 0) > PPB) {
    logger.error('special_round_probabilities_invalid', { game_code });
    return null;
  }
  const roll = secureRandomBigIntBelow(BigInt(PPB));
  const special_type = drawSpecialType(chances, Number(roll.value));
  if (!special_type) return null;

  const setting = settings.find((item) => item.special_type === special_type)!;
  const option_ids = groupOptionIds(options, setting.option_codes);
  if (!option_ids.length) {
    // Group options are missing from this round's config: play a normal round.
    logger.warn('special_round_group_empty', { game_code, special_type });
    return null;
  }
  const probability_ppb = chances.find((item) => item.type === special_type)!.probability_ppb;
  return {
    special_type,
    option_ids,
    probability_ppb,
    source: 'random',
    trigger_id: null,
    entropy_digest: specialEntropyDigest({ round_id, special_type, probability_ppb, roll_entropy_digest: roll.entropy_digest, source: 'random' }),
  };
};

/**
 * Inside the result transaction: mark the manual trigger used by this round.
 * The unique consumed_round_id and the IS NULL guard mean one trigger fires
 * exactly one round, even with two workers racing.
 */
export const claimSpecialTrigger = async (tx: Prisma.TransactionClient, decision: SpecialDecision, round_id: string): Promise<void> => {
  if (!decision.trigger_id) return;
  const claimed = await tx.specialRoundManualTrigger.updateMany({
    where: { id: decision.trigger_id, consumed_round_id: null },
    data: { consumed_round_id: round_id, consumed_at: new Date() },
  });
  if (claimed.count !== 1) throw new Error('Special round trigger was already used; decide the round again');
};

// ---------------------------------------------------------------------------
// Admin: preview, status, update, manual trigger

export type SpecialSettingsInput = Array<{ special_type: string; expected_per_day: number; option_codes: string[] }>;

const roundToCents = (value: number): number => Math.round(value * 100) / 100;

/** Validation errors in Bengali (empty when the settings can be saved). */
export const validateSpecialSettings = (
  game_code: SpecialRoundGameCode,
  input: SpecialSettingsInput,
  options: readonly SpecialOption[],
  rounds_per_day: number,
): string[] => {
  const errors: string[] = [];
  const max = config.special_rounds.max_expected_per_day;
  const known_codes = new Set(options.map((option) => option.code));
  const definitions = SPECIAL_ROUND_GAMES[game_code].types;
  for (const definition of definitions) {
    const item = input.find((entry) => entry.special_type === definition.type);
    if (!item) {
      errors.push(`${definition.label_bn}: সেটিং পাওয়া যায়নি`);
      continue;
    }
    const value = item.expected_per_day;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      errors.push(`${definition.label_bn}: দিনে গড় সংখ্যা ০ বা তার বেশি হতে হবে`);
    } else if (value > max) {
      errors.push(`${definition.label_bn}: দিনে গড়ে সর্বোচ্চ ${max} বার দেওয়া যায়`);
    } else if (Math.abs(roundToCents(value) - value) > 1e-9) {
      errors.push(`${definition.label_bn}: দশমিকের পরে সর্বোচ্চ ২ ঘর (যেমন ০.৫ বা ১.২৫)`);
    }
    const codes = item.option_codes;
    if (new Set(codes).size !== codes.length) errors.push(`${definition.label_bn}: একই অপশন দুইবার আছে`);
    const unknown = codes.filter((code) => !known_codes.has(code));
    if (unknown.length) errors.push(`${definition.label_bn}: অজানা অপশন ${unknown.join(', ')}`);
    if (value > 0 && codes.length === 0) {
      errors.push(`${definition.label_bn}: গ্রুপে অন্তত একটি অপশন রাখুন, অথবা দিনে গড় সংখ্যা ০ করুন`);
    }
  }
  const unknown_types = input.filter((entry) => !definitions.some((definition) => definition.type === entry.special_type));
  if (unknown_types.length) errors.push(`অজানা স্পেশাল টাইপ: ${unknown_types.map((entry) => entry.special_type).join(', ')}`);
  const total_ppb = input.reduce((sum, entry) => sum + perRoundProbabilityPpb(entry.expected_per_day, rounds_per_day), 0);
  if (total_ppb > PPB) errors.push('সব স্পেশাল মিলে প্রতি রাউন্ডের সম্ভাবনা ১০০% ছাড়িয়ে যাচ্ছে');
  return errors;
};

const multiplierLabel = (numerator: bigint, denominator: bigint): string => {
  const value = Number(numerator) / Number(denominator);
  return `${Number.isInteger(value) ? value : value.toFixed(2)}x`;
};

/** What the settings mean per round: chance, "1 in N", added return per option and warnings. */
export const describeSpecialSettings = (
  game_code: SpecialRoundGameCode,
  settings: readonly Pick<SpecialTypeSetting, 'special_type' | 'expected_per_day' | 'option_codes'>[],
  options: readonly SpecialOption[],
  rounds_per_day: number,
) => {
  const warning_pct = config.special_rounds.rtp_warning_pct;
  return SPECIAL_ROUND_GAMES[game_code].types.map((definition) => {
    const setting = settings.find((item) => item.special_type === definition.type);
    const expected = setting?.expected_per_day ?? 0;
    const probability_ppb = perRoundProbabilityPpb(expected, rounds_per_day);
    const codes = new Set(setting?.option_codes ?? []);
    const group = options
      .filter((option) => codes.has(option.code))
      .map((option) => {
        const added = addedRtpPct(probability_ppb, option.payout_numerator, option.payout_denominator);
        return {
          option_id: option.id,
          code: option.code,
          name: option.name,
          multiplier: multiplierLabel(option.payout_numerator, option.payout_denominator),
          added_rtp_pct: Number(added.toFixed(3)),
          warning: added > warning_pct,
        };
      });
    return {
      special_type: definition.type,
      label: definition.label,
      label_bn: definition.label_bn,
      side: definition.side,
      expected_per_day: expected,
      option_codes: [...codes],
      probability_ppb,
      per_round_pct: (probability_ppb / PPB) * 100,
      one_in_rounds: probability_ppb > 0 ? Math.round(PPB / probability_ppb) : null,
      group,
      max_added_rtp_pct: group.reduce((max, item) => Math.max(max, item.added_rtp_pct), 0),
      warning: group.some((item) => item.warning),
    };
  });
};

const serialiseOptions = (options: readonly SpecialOption[]) =>
  options.map((option) => ({
    id: option.id,
    code: option.code,
    name: option.name,
    display_order: option.display_order,
    multiplier: multiplierLabel(option.payout_numerator, option.payout_denominator),
  }));

type FiredRow = { special_type: string; round_id: string; round_number: bigint; created_at: Date; manual: boolean };

/** Special rounds that fired in a Dhaka calendar day (same day rule as Today's Round). */
const loadFired = async (game_code: SpecialRoundGameCode, period: 'today' | 'yesterday', now: Date): Promise<FiredRow[]> => {
  const window = getLeaderboardDayWindow(period, now);
  return prisma.$queryRaw<FiredRow[]>(Prisma.sql`
    SELECT res.special_type, r.id AS round_id, r.round_number, r.created_at,
      EXISTS (SELECT 1 FROM special_round_manual_triggers m WHERE m.consumed_round_id = r.id) AS manual
    FROM ${t(game_code, 'results')} res
    JOIN ${t(game_code, 'rounds')} r ON r.id = res.round_id
    JOIN games g ON g.id = r.game_id
    WHERE g.code = ${SPECIAL_ROUND_GAMES[game_code].db_game_code}
      AND res.special_type IS NOT NULL
      AND r.created_at >= ${window.from} AND r.created_at < ${window.to}
      AND r.status <> 'cancelled'
    ORDER BY r.round_number DESC`);
};

export const getSpecialRoundOverview = async (game_code: SpecialRoundGameCode, now = new Date()) => {
  const [settings, options, cycle, fired_today, fired_yesterday, player_limit] = await Promise.all([
    loadSpecialSettings(game_code),
    loadActiveOptions(game_code),
    getRoundsPerDay(game_code, now.getTime()),
    loadFired(game_code, 'today', now),
    loadFired(game_code, 'yesterday', now),
    loadSpecialPlayerLimit(game_code),
  ]);
  const global_enabled = await loadSpecialGlobalEnabled(true);
  const today = businessDateString(now);
  const yesterday = shiftDateString(today, -1);
  const [money_today, money_yesterday, pending_triggers] = await Promise.all([
    loadSpecialStatsByType(game_code, today),
    loadSpecialStatsByType(game_code, yesterday),
    prisma.specialRoundManualTrigger.findMany({ where: { game_code, consumed_round_id: null }, orderBy: { created_at: 'asc' }, select: { id: true, special_type: true, created_at: true } }),
  ]);
  const described = describeSpecialSettings(game_code, settings, options, cycle.rounds_per_day);
  return {
    game_code,
    /** Central switch for all games; false = no special rounds anywhere. */
    global_enabled,
    rounds_per_day: cycle.rounds_per_day,
    cycle_ms: cycle.cycle_ms,
    cycle_source: cycle.source,
    limits: {
      max_expected_per_day: config.special_rounds.max_expected_per_day,
      rtp_warning_pct: config.special_rounds.rtp_warning_pct,
      max_real_players_limit: config.special_rounds.max_real_players_limit,
      max_specials_per_day_limit: config.special_rounds.max_specials_per_day_limit,
    },
    fired_today_total: fired_today.length,
    player_limit,
    manual_trigger_enabled: config.special_rounds.manual_trigger_enabled,
    pending_manual_triggers: pending_triggers,
    options: serialiseOptions(options),
    types: described.map((item) => {
      const setting = settings.find((entry) => entry.special_type === item.special_type)!;
      const money = (map: Map<string, { rounds: number; wagered: bigint; paid_out: bigint }>) => {
        const row = map.get(item.special_type);
        return { settled_rounds: row?.rounds ?? 0, wagered: (row?.wagered ?? 0n).toString(), paid_out: (row?.paid_out ?? 0n).toString(), house_profit: ((row?.wagered ?? 0n) - (row?.paid_out ?? 0n)).toString() };
      };
      return {
        ...item,
        is_default: setting.is_default,
        updated_at: setting.updated_at,
        fired_today: fired_today.filter((row) => row.special_type === item.special_type).length,
        fired_yesterday: fired_yesterday.filter((row) => row.special_type === item.special_type).length,
        fired_today_rounds: fired_today
          .filter((row) => row.special_type === item.special_type)
          .map((row) => ({ round_id: row.round_id, round_number: row.round_number.toString(), created_at: row.created_at, manual: row.manual })),
        money_today: money(money_today),
        money_yesterday: money(money_yesterday),
      };
    }),
  };
};

/** Effect of proposed settings, before saving. Saves nothing. */
export const previewSpecialSettings = async (
  game_code: SpecialRoundGameCode,
  input: SpecialSettingsInput,
  max_real_players?: number,
  max_specials_per_day?: number,
) => {
  const [current, options, cycle] = await Promise.all([loadSpecialSettings(game_code), loadActiveOptions(game_code), getRoundsPerDay(game_code)]);
  const errors = validateSpecialSettings(game_code, input, options, cycle.rounds_per_day);
  if (max_real_players !== undefined) {
    const limit_error = validateSpecialPlayerLimit(max_real_players);
    if (limit_error) errors.push(limit_error);
  }
  if (max_specials_per_day !== undefined) {
    const cap_error = validateSpecialDailyCap(max_specials_per_day);
    if (cap_error) errors.push(cap_error);
  }
  const proposed = describeSpecialSettings(game_code, input, options, cycle.rounds_per_day);
  const before = describeSpecialSettings(game_code, current, options, cycle.rounds_per_day);
  const notes: string[] = [];
  const all_codes = SPECIAL_ROUND_GAMES[game_code].types.map((definition) => input.find((entry) => entry.special_type === definition.type)?.option_codes ?? []);
  const shared = all_codes[0]!.filter((code) => all_codes[1]!.includes(code));
  if (shared.length) notes.push(`${shared.join(', ')} দুই গ্রুপেই আছে: দুই স্পেশালেই জিতবে`);
  return { valid: errors.length === 0, errors, notes, rounds_per_day: cycle.rounds_per_day, before, after: proposed, applies_from: 'next_round' as const };
};

const settingsJson = (settings: readonly Pick<SpecialTypeSetting, 'special_type' | 'expected_per_day' | 'option_codes'>[]): Prisma.InputJsonArray =>
  settings.map((item) => ({ special_type: item.special_type, expected_per_day: item.expected_per_day, option_codes: [...item.option_codes] }));

/** Save both types of a game. Applies from the next round; past results never change. */
export const updateSpecialSettings = async (
  game_code: SpecialRoundGameCode,
  body: { types: SpecialSettingsInput; max_real_players?: number; max_specials_per_day?: number; reason: string },
  context: AdminAuditContext,
) => {
  if (!context.admin_user_id) throw new AppError(httpStatus.UNAUTHORIZED, 'Admin identity is required');
  const [options, cycle] = await Promise.all([loadActiveOptions(game_code), getRoundsPerDay(game_code)]);
  const errors = validateSpecialSettings(game_code, body.types, options, cycle.rounds_per_day);
  if (body.max_real_players !== undefined) {
    const limit_error = validateSpecialPlayerLimit(body.max_real_players);
    if (limit_error) errors.push(limit_error);
  }
  if (body.max_specials_per_day !== undefined) {
    const cap_error = validateSpecialDailyCap(body.max_specials_per_day);
    if (cap_error) errors.push(cap_error);
  }
  if (errors.length) throw new AppError(httpStatus.UNPROCESSABLE_ENTITY, errors.join('; '));

  await prisma.$transaction(async (tx) => {
    const previous = await loadSpecialSettings(game_code, tx);
    const previous_limit = await loadSpecialPlayerLimit(game_code, tx);
    for (const item of body.types) {
      const data = { expected_per_day: item.expected_per_day, option_codes: [...item.option_codes], updated_by: context.admin_user_id };
      await tx.specialRoundConfig.upsert({
        where: { game_code_special_type: { game_code, special_type: item.special_type } },
        create: { game_code, special_type: item.special_type, ...data },
        update: data,
      });
    }
    const next_limit = body.max_real_players ?? previous_limit.max_real_players;
    const next_cap = body.max_specials_per_day ?? previous_limit.max_specials_per_day;
    if (body.max_real_players !== undefined || body.max_specials_per_day !== undefined) {
      const data = { max_real_players: next_limit, max_specials_per_day: next_cap, updated_by: context.admin_user_id };
      await tx.specialRoundGameSetting.upsert({ where: { game_code }, create: { game_code, ...data }, update: data });
    }
    await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
      action: 'special_round.config.updated',
      entity_type: SPECIAL_ROUND_AUDIT_ENTITY,
      entity_id: game_code,
      old_values: { game_code, types: settingsJson(previous), max_real_players: previous_limit.max_real_players, max_specials_per_day: previous_limit.max_specials_per_day },
      new_values: { game_code, types: settingsJson(body.types), max_real_players: next_limit, max_specials_per_day: next_cap, reason: body.reason },
    });
  });
  return getSpecialRoundOverview(game_code);
};

export const specialSettingsHistory = (game_code: SpecialRoundGameCode, limit = 30) =>
  prisma.auditLog.findMany({
    where: { entity_type: SPECIAL_ROUND_AUDIT_ENTITY, entity_id: game_code },
    orderBy: { created_at: 'desc' },
    take: Math.min(Math.max(limit, 1), 100),
    select: {
      id: true,
      action: true,
      old_values: true,
      new_values: true,
      created_at: true,
      admin_user: { select: { id: true, email: true, display_name: true } },
    },
  });

/**
 * Demo/staging test: the next round of this game becomes the given special.
 * Off in production (SPECIAL_ROUND_MANUAL_TRIGGER), super admins only, audited.
 */
export const triggerSpecialRound = async (
  game_code: SpecialRoundGameCode,
  body: { special_type: string; reason: string },
  context: AdminAuditContext,
) => {
  if (!config.special_rounds.manual_trigger_enabled) {
    throw new AppError(httpStatus.FORBIDDEN, 'Manual special rounds are switched off on this server');
  }
  if (context.actor_role !== AdminRole.super_admin && context.actor_role !== AdminRole.dev_super_admin) {
    throw new AppError(httpStatus.FORBIDDEN, 'Only a super admin can trigger a special round');
  }
  if (!SPECIAL_ROUND_GAMES[game_code].types.some((definition) => definition.type === body.special_type)) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Unknown special type for this game');
  }
  return prisma.$transaction(async (tx) => {
    const trigger = await tx.specialRoundManualTrigger.create({
      data: { game_code, special_type: body.special_type, created_by: context.admin_user_id },
    });
    await writeAdminAudit(tx, { ...context, outcome: 'success' }, {
      action: 'special_round.manual_trigger',
      entity_type: SPECIAL_ROUND_AUDIT_ENTITY,
      entity_id: game_code,
      new_values: { game_code, special_type: body.special_type, trigger_id: trigger.id, reason: body.reason, node_env: config.node_env },
    });
    return { id: trigger.id, special_type: trigger.special_type, created_at: trigger.created_at };
  });
};
