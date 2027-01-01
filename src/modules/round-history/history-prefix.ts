import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';

const tables = {
  GREEDY: 'greedy',
  GREEDY_CLASSIC: 'greedy_classic',
  TEEN_PATTI: 'teen_patti',
  LUCKY_77: 'lucky_77',
} as const;
type GameCode = keyof typeof tables;
type Prefix = { through: bigint; total: number };
type Entry = { gameId: string; expires: number; pending: Promise<Prefix> };
const entries = new Map<GameCode, Entry>();
const HOUR = 60 * 60 * 1000;
const empty = { through: 0n, total: 0 };

// Round numbers increase per game. Only closed and cancelled rounds are
// terminal. Never cache a mutable result or a player row. Count actual
// results, not round numbers (gaps and cancellations are valid).
async function extend(code: GameCode, gameId: string, previous: Prefix): Promise<Prefix> {
  const rounds = Prisma.raw(tables[code] + '_rounds');
  const results = Prisma.raw(tables[code] + '_round_results');
  const [row] = await prisma.$queryRaw<Array<{
    through: bigint | null;
    first_mutable: bigint | null;
    total: bigint;
  }>>(Prisma.sql`
    SELECT MAX(r.round_number) FILTER (WHERE r.status IN ('closed', 'cancelled')) AS through,
           MIN(r.round_number) FILTER (WHERE r.status NOT IN ('closed', 'cancelled')) AS first_mutable,
           COUNT(j.round_id) FILTER (WHERE r.status = 'closed') AS total
    FROM ${rounds} r LEFT JOIN ${results} j ON j.round_id = r.id
    WHERE r.game_id = ${gameId} AND r.round_number > ${previous.through}
  `);
  // If an older round is still mutable, keep it in the live count.
  if (row?.through == null || (row.first_mutable != null && row.first_mutable <= row.through)) {
    return previous;
  }
  return { through: row.through, total: previous.total + Number(row.total) };
}

// Bound the live tail to roughly one hour of rounds. The page and that tail
// are read together using the existing (game_id, round_number) index.
export function historyPrefix(code: GameCode, gameId: string): Promise<Prefix> {
  const entry = entries.get(code);
  const current = entry?.gameId === gameId ? entry : undefined;
  if (current && current.expires > Date.now()) return current.pending;
  const pending = (current?.pending ?? Promise.resolve(empty))
    .then((previous) => extend(code, gameId, previous))
    .catch((error) => {
      if (entries.get(code)?.pending === pending) entries.delete(code);
      throw error;
    });
  entries.set(code, { gameId, expires: Date.now() + HOUR, pending });
  return pending;
}

// After listen, do the one-time historical counts serially, outside request
// handlers. A request arriving during its game's count shares the same work.
export async function warmHistoryCounts(): Promise<void> {
  const games = await prisma.game.findMany({
    where: { code: { in: Object.keys(tables) } },
    select: { code: true, id: true },
  });
  for (const game of games) {
    await historyPrefix(game.code as GameCode, game.id);
  }
}
