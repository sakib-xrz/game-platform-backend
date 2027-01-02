import { expect, it } from 'vitest';
import { playerStatementNames } from '@/lib/player-statements';

it('names only fixed player SELECTs and keeps bind values out of statement names', () => {
  const name = playerStatementNames();
  const sql = '  SELECT /* player-read */ * FROM wallets WHERE user_id = $1';
  const first = { sql, args: ['private-player'] };
  const second = { sql, args: ['other-player'] };
  expect(name(first)).toBe('player_read_1');
  expect(name(second)).toBe(name(first));
  expect(name({ sql: sql + ' LIMIT 1' })).not.toBe(name(first));
  expect(name({ sql: 'SELECT * FROM wallets WHERE user_id = $1' })).toBe('');
  expect(name({ sql: 'UPDATE wallets SET balance = $1' })).toBe('');
  expect(name({ sql: 'SELECT "public"."lucky_77_config_versions"."id" FROM "public"."lucky_77_runtime_state"' })).not.toBe('');
  expect(name({ sql: 'SELECT "public"."lucky_77_config_versions"."id" FROM "public"."lucky_77_config_versions"' })).toBe('');
});

it('bounds the number of names without reassigning a previously prepared query', () => {
  const name = playerStatementNames();
  const query = (n: number) => ({ sql: 'SELECT /* player-read */ $1 AS field_' + n });
  expect(name({ sql: 'SELECT /* player-read */ ' + ' '.repeat(8192) })).toBe('');
  const keys = Array.from({ length: 24 }, (_, i) => name(query(i)));
  expect(new Set(keys).size).toBe(24);
  expect(name(query(24))).toBe('');
  expect(name(query(0))).toBe(keys[0]);
});

it('keeps explicitly marked fixed bet writes in their own bounded namespace', () => {
  const name = playerStatementNames();
  const sql = '/* bet-write */ WITH confirmed AS (UPDATE wallets SET balance = $1 RETURNING id) SELECT * FROM confirmed';
  expect(name({ sql })).toBe('bet_write_1');
  expect(name({ sql })).toBe('bet_write_1');
  expect(name({ sql: 'SELECT /* player-read */ $1' })).toBe('player_read_1');
  expect(name({ sql: '/* bet-write */ DELETE FROM wallets' })).toBe('');
});
