import { expect, it } from 'vitest';
import { parseNames, roundNames } from '@/modules/game-bot/round-names';

const rows = Array.from({ length: 500 }, (_, index) => ({
  slot: index + 1, imported_at: new Date(100),
  name: 'Alias ' + String.fromCharCode(65 + Math.floor(index / 26), 65 + index % 26),
}));

it('accepts names only, normalizes spaces, rejects invalid or duplicate rows', () => {
  const input = rows.map(r => ({ ...r, age: 20, city: 'unused' }));
  expect(parseNames(input)).toEqual(rows.map(r => r.name));
  expect(() => parseNames(input.slice(1))).toThrow('500');
  for (const name of [' ', '<script>', 'ALIAS  AB', 'A'.repeat(65), 'A\u202eB']) {
    expect(() => parseNames([{ name }, ...input.slice(1)])).toThrow();
  }
});

it('uses each slot exactly once and stays stable across workers, cache churn and restarts', () => {
  const a = roundNames(rows);
  const b = roundNames(rows);
  const expected = new Set(rows.map(r => r.name));
  const first = rows.map(r => a('first', r.slot));
  expect(new Set(first)).toEqual(expected);
  expect(rows.map(r => b('first', r.slot))).toEqual(first);
  expect(rows.map(r => b('second', r.slot))).not.toEqual(first);
  for (let i = 0; i < 150; i++) a('other-' + i, 10);
  expect(rows.map(r => a('first', r.slot))).toEqual(first);
  expect(a('first', 10, new Date(99))).toBeUndefined();
  expect(a('first', 10, new Date(101))).toBe(first[9]);
  expect(a('first', 0)).toBeUndefined();
  expect(roundNames([])('first', 1)).toBeUndefined();
  expect(() => roundNames(rows.slice(1))).toThrow('Incomplete');
});
