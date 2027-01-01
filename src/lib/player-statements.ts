// Only fixed, parameterized player reads are eligible. Prisma generates the
// config lookup itself, so recognize that shape separately from tagged SQL.
const gameConfig = /^SELECT "public"\."(?:greedy|greedy_classic|lucky_77|teen_patti)_config_versions"\./;

export function playerStatementNames() {
  const names = new Map<string, string>();
  return ({ sql }: { sql: string }): string => {
    const existing = names.get(sql);
    if (existing) return existing;
    // pg treats an empty name as an unnamed query. Never evict and reassign
    // names while any connection may still have the old statement prepared.
    if (names.size >= 24 || sql.length > 8192) return '';
    const tagged = /^\s*SELECT \/\* player-read \*\//.test(sql);
    if (!tagged && !(gameConfig.test(sql) && sql.includes('_runtime_state"'))) return '';
    const name = 'player_read_' + (names.size + 1);
    names.set(sql, name);
    return name;
  };
}
