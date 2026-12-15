/**
 * How a special result is shown and paid, shared by both games' workers and
 * player APIs. A special result has no single winning option: it carries the
 * special type and the option versions of the winning group, fixed at draw.
 */
import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { SPECIAL_ROUND_GAMES, specialTypeDefinition, type SpecialRoundGameCode } from './special-round.definitions';
import type { WinningOptionPayout } from './special-round.engine';

type Db = Prisma.TransactionClient | typeof prisma;

const OPTION_TABLE: Record<SpecialRoundGameCode, string> = {
  greedy: 'greedy_option_versions',
  'greedy-classic': 'greedy_classic_option_versions',
};

export const SPECIAL_ALGORITHM_VERSION = 'special-round-v1';

/** Winning group with each option's own multiplier. */
export const loadSpecialWinners = async (
  game_code: SpecialRoundGameCode,
  option_ids: readonly string[],
  db: Db = prisma,
): Promise<WinningOptionPayout[]> => {
  if (!option_ids.length) return [];
  const rows = await db.$queryRaw<Array<{ id: string; payout_numerator: bigint; payout_denominator: bigint }>>(Prisma.sql`
    SELECT id, payout_numerator, payout_denominator FROM ${Prisma.raw(OPTION_TABLE[game_code])}
    WHERE id IN (${Prisma.join([...option_ids])})`);
  return rows.map((row) => ({ option_id: row.id, payout_numerator: row.payout_numerator, payout_denominator: row.payout_denominator }));
};

export type PublicSpecialResult = {
  type: string;
  label: string;
  /** Which bottom corner label the draw lands on. */
  side: 'left' | 'right';
  winning_option_ids: string[];
};

/** Player-facing description of a special result (null for a normal round). */
export const publicSpecial = (
  game_code: SpecialRoundGameCode,
  result: { special_type?: string | null; special_option_ids?: readonly string[] | null } | null | undefined,
): PublicSpecialResult | null => {
  if (!result?.special_type) return null;
  const definition = specialTypeDefinition(game_code, result.special_type);
  return {
    type: result.special_type,
    label: definition?.label ?? result.special_type,
    side: definition?.side ?? 'left',
    winning_option_ids: [...(result.special_option_ids ?? [])],
  };
};

/**
 * Stand-in for `winning_option` on special results, so a client that does
 * not know specials yet still shows "Salad"/"JACKPOT" instead of crashing.
 */
export const specialPseudoOption = (game_code: SpecialRoundGameCode, special_type: string) => {
  const definition = specialTypeDefinition(game_code, special_type);
  return {
    id: `special:${special_type}`,
    code: special_type,
    name: definition?.label ?? special_type,
    image_url: null,
    display_order: 0,
    payout_numerator: 0n,
    payout_denominator: 1n,
  };
};

export const isSpecialGameDefined = (game_code: string): game_code is SpecialRoundGameCode => game_code in SPECIAL_ROUND_GAMES;
