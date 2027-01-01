import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { tables, type GameCode } from './snapshot-reads';

type Option = {
  id: string; code: string; name: string; image_url: string | null;
  display_order: number; is_enabled: boolean;
};
type Chip = { id: string; amount: bigint; display_order: number; is_enabled: boolean };
type Config = {
  id: string; version: number;
  betting_duration_ms: number; lock_duration_ms: number;
  drawing_duration_ms: number; result_duration_ms: number;
  min_bet: bigint; max_single_bet: bigint; max_round_bet: bigint;
};
type Multipliers<T> = { payout_numerator: T; payout_denominator: T };
type Rates = { rake_bps: number; winner_payout_bps: number };
type ConfigRow = Config & Partial<Rates> & {
  options: (Option & Partial<Multipliers<string>>)[];
  chip_values: (Omit<Chip, 'amount'> & { amount: string })[];
};

export function readConfigs(code: 'TEEN_PATTI'): Promise<Array<Config & Rates & {
  options: Option[]; chip_values: Chip[];
}>>;
export function readConfigs(code: Exclude<GameCode, 'TEEN_PATTI'>): Promise<Array<Config & {
  options: (Option & Multipliers<bigint>)[]; chip_values: Chip[];
}>>;
export async function readConfigs(code: GameCode) {
  const prefix = tables[code];
  const teen = code === 'TEEN_PATTI';
  // Aggregate each collection separately to avoid multiplying options by
  // chips. JSON numbers cannot represent all PostgreSQL bigint values.
  const multipliers = teen ? Prisma.empty : Prisma.sql`
    , 'payout_numerator', o.payout_numerator::text, 'payout_denominator', o.payout_denominator::text
  `;
  const rows = await prisma.$queryRaw<ConfigRow[]>(Prisma.sql`
    SELECT /* player-read */ c.id, c.version, c.betting_duration_ms, c.lock_duration_ms,
           c.drawing_duration_ms, c.result_duration_ms, c.min_bet, c.max_single_bet, c.max_round_bet,
           ${teen ? Prisma.sql`c.rake_bps, c.winner_payout_bps,` : Prisma.empty}
           COALESCE((
             SELECT json_agg(json_build_object(
               'id', o.id, 'code', o.code, 'name', o.name, 'image_url', o.image_url,
               'display_order', o.display_order, 'is_enabled', o.is_enabled ${multipliers}
             ) ORDER BY o.display_order)
             FROM ${Prisma.raw(prefix + '_option_versions')} o
             WHERE o.config_version_id = c.id AND o.is_enabled
           ), '[]'::json) AS options,
           COALESCE((
             SELECT json_agg(json_build_object(
               'id', v.id, 'amount', v.amount::text, 'display_order', v.display_order, 'is_enabled', v.is_enabled
             ) ORDER BY v.display_order)
             FROM ${Prisma.raw(prefix + '_chip_value_versions')} v
             WHERE v.config_version_id = c.id AND v.is_enabled
           ), '[]'::json) AS chip_values
      FROM games g
      JOIN ${Prisma.raw(prefix + '_runtime_state')} s ON s.game_id = g.id
      LEFT JOIN ${Prisma.raw(prefix + '_rounds')} r ON r.id = s.current_round_id AND r.game_id = g.id
      JOIN ${Prisma.raw(prefix + '_config_versions')} c ON c.id IN (s.active_config_version_id, r.config_version_id)
     WHERE g.code = ${code}
  `);
  return rows.map(({ options, chip_values, ...config }) => ({
    ...config,
    options: teen ? options : options.map((o) => {
      if (o.payout_numerator == null || o.payout_denominator == null) {
        throw new Error('Missing option multiplier');
      }
      return {
        ...o,
        payout_numerator: BigInt(o.payout_numerator),
        payout_denominator: BigInt(o.payout_denominator),
      };
    }),
    chip_values: chip_values.map((v) => ({ ...v, amount: BigInt(v.amount) })),
  }));
}
