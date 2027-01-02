import { createHash } from 'node:crypto';

export const POOL_SIZE = 500;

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

// The import shuffles the pool once. Both processes walk that same pool in
// round-specific order. A stride coprime to 500 visits every slot exactly once.
export function roundNames(rows: NameRow[]): (roundId: string, seed: number, firstBet?: Date) => string | undefined {
  if (!rows.length) return () => undefined;
  if (rows.length !== POOL_SIZE || rows.some((r, i) => r.slot !== i + 1)) {
    throw new Error('Incomplete bot name pool');
  }
  const names = parseNames(rows);
  const imported = rows[0]!.imported_at.getTime();
  const rounds = new Map<string, { start: number; stride: number }>();
  return (roundId: string, seed: number, firstBet?: Date) => {
    if (!roundId || !Number.isInteger(seed) || seed < 1 || seed > POOL_SIZE ||
        (firstBet && firstBet.getTime() < imported)) return undefined;
    let order = rounds.get(roundId);
    if (!order) {
      const digest = createHash('sha256').update(roundId).digest();
      const start = digest.readUInt32BE(0) % POOL_SIZE;
      const n = digest.readUInt32BE(4) % 200;
      const stride = 10 * Math.floor(n / 4) + [1, 3, 7, 9][n % 4]!;
      order = { start, stride };
      if (rounds.size >= 128) rounds.delete(rounds.keys().next().value!);
      rounds.set(roundId, order);
    }
    return names[(order.start + (seed - 1) * order.stride) % POOL_SIZE];
  };
}
