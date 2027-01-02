// Only fixed, parameterized player reads and bet writes are eligible. Prisma generates the
// config lookup itself, so recognize that shape separately from tagged SQL.
const gameConfig = /^SELECT "public"\."(?:greedy|greedy_classic|lucky_77|teen_patti)_config_versions"\./;

export function playerStatementNames() {
  const reads = new Map<string, string>();
  const writes = new Map<string, string>();
  return ({ sql }: { sql: string }): string => {
    const write = /^\s*\/\* bet-write \*\/\s*(?:INSERT|UPDATE|WITH)\b/.test(sql);
    const names = write ? writes : reads;
    const existing = names.get(sql);
    if (existing) return existing;
    // pg treats an empty name as an unnamed query. Never evict and reassign
    // names while any connection may still have the old statement prepared.
    if (names.size >= 24 || sql.length > 8192) return '';
    const tagged = /^\s*SELECT \/\* player-read \*\//.test(sql);
    if (!write && !tagged && !(gameConfig.test(sql) && sql.includes('_runtime_state"'))) return '';
    const name = (write ? 'bet_write_' : 'player_read_') + (names.size + 1);
    names.set(sql, name);
    return name;
  };
}
