/**
 * Real-player money of special rounds, per business day, game and type.
 * Written next to daily_game_house_stats in the same settlement transaction,
 * so reports keep counting special rounds while the profit/loss steering can
 * subtract them: a special is never compensated for by tighter normal rounds.
 */
import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

/** Aggregate key that means "every game together" (same as the steering's). */
const ALL_GAMES = 'all';

export const recordSpecialRoundMoney = async (
  tx: Db,
  input: { game_code: string; stat_date: string; special_type: string; wagered: bigint; paid_out: bigint },
): Promise<void> => {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO house_special_round_daily_stats AS t (game_code, stat_date, special_type, rounds, total_wagered, total_paid_out, updated_at)
    VALUES (${input.game_code}, ${input.stat_date}, ${input.special_type}, 0, ${input.wagered}, ${input.paid_out}, CURRENT_TIMESTAMP)
    ON CONFLICT (game_code, stat_date, special_type) DO UPDATE SET
      total_wagered = t.total_wagered + EXCLUDED.total_wagered,
      total_paid_out = t.total_paid_out + EXCLUDED.total_paid_out,
      updated_at = CURRENT_TIMESTAMP`);
};

/** Counts a settled special round once (called on the settled transition only). */
export const recordSpecialRoundSettled = async (
  tx: Db,
  input: { game_code: string; stat_date: string; special_type: string },
): Promise<void> => {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO house_special_round_daily_stats AS t (game_code, stat_date, special_type, rounds, updated_at)
    VALUES (${input.game_code}, ${input.stat_date}, ${input.special_type}, 1, CURRENT_TIMESTAMP)
    ON CONFLICT (game_code, stat_date, special_type) DO UPDATE SET
      rounds = t.rounds + 1,
      updated_at = CURRENT_TIMESTAMP`);
};

/** Special-round money of a game (or 'all') over some business dates. */
export const loadSpecialStatsForDates = async (
  game_code: string,
  stat_dates: readonly string[],
  db: Db = prisma,
): Promise<{ wagered: bigint; paid_out: bigint }> => {
  if (!stat_dates.length) return { wagered: 0n, paid_out: 0n };
  const rows = await db.$queryRaw<Array<{ wagered: string; paid_out: string }>>(Prisma.sql`
    SELECT COALESCE(SUM(total_wagered), 0)::text AS wagered, COALESCE(SUM(total_paid_out), 0)::text AS paid_out
    FROM house_special_round_daily_stats
    WHERE stat_date IN (${Prisma.join([...stat_dates])})
      ${game_code === ALL_GAMES ? Prisma.empty : Prisma.sql`AND game_code = ${game_code}`}`);
  return { wagered: BigInt(rows[0]?.wagered ?? '0'), paid_out: BigInt(rows[0]?.paid_out ?? '0') };
};

/** Per-type money and settled round counts of one game on one business date. */
export const loadSpecialStatsByType = async (
  game_code: string,
  stat_date: string,
  db: Db = prisma,
): Promise<Map<string, { rounds: number; wagered: bigint; paid_out: bigint }>> => {
  const rows = await db.houseSpecialRoundDailyStat.findMany({ where: { game_code, stat_date } });
  return new Map(rows.map((row) => [row.special_type, { rounds: row.rounds, wagered: row.total_wagered, paid_out: row.total_paid_out }]));
};
