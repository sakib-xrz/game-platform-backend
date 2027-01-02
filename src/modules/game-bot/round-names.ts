import { createHash } from 'node:crypto';
import { BOT_GAME_CODES } from './bot-name-pools';

export const POOL_SIZE = 500;
export const GAME_SLICE_SIZE = POOL_SIZE / BOT_GAME_CODES.length; // 125 disjoint names per game

const GAME_SLICE_INDEX = new Map<string, number>(
  BOT_GAME_CODES.map((code, index) => [code, index]),
);

export function parseNames(input: unknown): string[] {
  if (!Array.isArray(input) || input.length !== POOL_SIZE) {
    throw new Error('Expected exactly 500 bot names');
  }
  const unique = new Set<string>();
  return input.map((person, i) => {
    const name = typeof person?.name === 'string'
      ? person.name.normalize('NFC').trim().replace(/ +/g, ' ') : '';
    if (!/^\p{L}[\p{L}\p{M} .’'-]{0,63}$/u.test(name)) throw new Error('Invalid name at row ' + (i + 1));
    const key = name.toLowerCase();
    if (unique.has(key)) throw new Error('Duplicate name at row ' + (i + 1));
    unique.add(key);
    return name;
  });
}

type NameRow = { slot: number; name: string; imported_at: Date };

// The import shuffles the 500-name pool once. Each of the 4 games walks its own
// disjoint 125-name slice in round-specific order so two games running at the
// same time can never pick the same bot name.
export function roundNames(
  rows: NameRow[],
): (roundId: string, seed: number, firstBet?: Date, gameCode?: string) => string | undefined {
  if (!rows.length) return () => undefined;
  if (rows.length !== POOL_SIZE || rows.some((r, i) => r.slot !== i + 1)) {
    throw new Error('Incomplete bot name pool');
  }
  const names = parseNames(rows);
  const imported = rows[0]!.imported_at.getTime();
  const rounds = new Map<string, { start: number; stride: number }>();

  return (roundId: string, seed: number, firstBet?: Date, gameCode?: string) => {
    if (!roundId || !Number.isInteger(seed) || seed < 1 || seed > POOL_SIZE ||
        (firstBet && firstBet.getTime() < imported)) return undefined;

    const sliceIndex = gameCode ? GAME_SLICE_INDEX.get(gameCode) : undefined;
    if (sliceIndex !== undefined) {
      const cacheKey = `${gameCode}:${roundId}`;
      let order = rounds.get(cacheKey);
      if (!order) {
        const digest = createHash('sha256').update(cacheKey).digest();
        const start = digest.readUInt32BE(0) % GAME_SLICE_SIZE;
        // 125 = 5^3, so every stride not divisible by 5 (100 choices in 1..124) is coprime to 125.
        const n = digest.readUInt32BE(4) % 100;
        const stride = 5 * Math.floor(n / 4) + [1, 2, 3, 4][n % 4]!;
        order = { start, stride };
        if (rounds.size >= 256) rounds.delete(rounds.keys().next().value!);
        rounds.set(cacheKey, order);
      }
      const offset = sliceIndex * GAME_SLICE_SIZE;
      const localSlot = (seed - 1) % GAME_SLICE_SIZE;
      return names[offset + ((order.start + localSlot * order.stride) % GAME_SLICE_SIZE)];
    }

    let order = rounds.get(roundId);
    if (!order) {
      const digest = createHash('sha256').update(roundId).digest();
      const start = digest.readUInt32BE(0) % POOL_SIZE;
      const n = digest.readUInt32BE(4) % 200;
      const stride = 10 * Math.floor(n / 4) + [1, 3, 7, 9][n % 4]!;
      order = { start, stride };
      if (rounds.size >= 256) rounds.delete(rounds.keys().next().value!);
      rounds.set(roundId, order);
    }
    return names[(order.start + (seed - 1) * order.stride) % POOL_SIZE];
  };
}
