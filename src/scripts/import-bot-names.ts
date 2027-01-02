import 'dotenv/config';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { parseNames } from '../modules/game-bot/round-names';

async function main() {
  const file = process.argv[2];
  if (!file || !process.env.DATABASE_URL) throw new Error('Provide a file and DATABASE_URL');
  const names = parseNames(JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')));
  for (let i = names.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [names[i], names[j]] = [names[j]!, names[i]!];
  }

  const db = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '3s'");
    await db.query('LOCK TABLE game_bot_names IN SHARE ROW EXCLUSIVE MODE');
    const inserted = await db.query(`
      INSERT INTO game_bot_names (slot, name)
      SELECT position, alias FROM unnest($1::text[]) WITH ORDINALITY AS t(alias, position)
      WHERE NOT EXISTS (SELECT 1 FROM game_bot_names)
    `, [names]);
    const saved = await db.query('SELECT name FROM game_bot_names');
    const pool = new Set(saved.rows.map(row => row.name));
    if (pool.size !== names.length || names.some(name => !pool.has(name))) {
      throw new Error('Existing pool differs');
    }
    await db.query('COMMIT');
    console.log(JSON.stringify({ inserted: inserted.rowCount, verified: pool.size }));
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  // Never print source records, connection strings or DB constraint details.
  console.error('Bot name import failed. Check the input, migration and existing pool.',
    error instanceof pg.DatabaseError ? error.code : '');
  process.exitCode = 1;
});
