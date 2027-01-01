import { Prisma, type GameStatus, type GreedyRoundStatus, type GreedyRuntimeStatus, type SettlementOutcome } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { ensureWallet } from '@/modules/wallet/wallet.services';

// Identifiers come exclusively from the four server-side game constants.
// Every player value is bound and the result of these reads is never cached.
export const tables = {
  GREEDY: 'greedy',
  GREEDY_CLASSIC: 'greedy_classic',
  LUCKY_77: 'lucky_77',
  TEEN_PATTI: 'teen_patti',
} as const;
export type GameCode = keyof typeof tables;

type Header = {
  game_id: string;
  game_name: string;
  game_status: GameStatus;
  runtime_status: GreedyRuntimeStatus;
  revision: bigint;
  active_config_version_id: string | null;
  round_id: string | null;
  round_number: bigint;
  round_status: GreedyRoundStatus;
  config_version_id: string;
  betting_started_at: Date | null;
  betting_ends_at: Date | null;
  locked_at: Date | null;
  drawing_started_at: Date | null;
  result_reveal_at: Date | null;
  round_created_at: Date;
  server_time: Date;
  wallet_id: string | null;
  balance: bigint;
  version: number;
  wallet_created_at: Date;
  wallet_updated_at: Date;
  currency_id: string;
  currency_code: string;
  currency_name: string;
  currency_symbol: string | null;
  currency_created_at: Date;
  currency_updated_at: Date;
};

// Read runtime, current round, wallet and currency in one statement. This
// also keeps the round and its configuration ID on the same DB snapshot.
export async function readSnapshotHeader(code: GameCode, userId: string, currency: string) {
  const prefix = tables[code];
  const [row] = await prisma.$queryRaw<Header[]>(Prisma.sql`
    SELECT /* player-read */ g.id AS game_id, g.name AS game_name, g.status::text AS game_status,
           s.status::text AS runtime_status, s.revision, s.active_config_version_id,
           r.id AS round_id, r.round_number, r.status::text AS round_status, r.config_version_id,
           r.betting_started_at, r.betting_ends_at, r.locked_at, r.drawing_started_at,
           r.result_reveal_at, r.created_at AS round_created_at, CURRENT_TIMESTAMP AS server_time,
           w.id AS wallet_id, w.balance, w.version, w.created_at AS wallet_created_at,
           w.updated_at AS wallet_updated_at, c.id AS currency_id, c.code AS currency_code,
           c.name AS currency_name, c.symbol AS currency_symbol, c.created_at AS currency_created_at,
           c.updated_at AS currency_updated_at
      FROM games g
      JOIN ${Prisma.raw(prefix + '_runtime_state')} s ON s.game_id = g.id
      LEFT JOIN ${Prisma.raw(prefix + '_rounds')} r ON r.id = s.current_round_id AND r.game_id = g.id
      LEFT JOIN currencies c ON c.code = ${currency} AND c.is_active
      LEFT JOIN wallets w ON w.currency_id = c.id AND w.user_id = ${userId}
     WHERE g.code = ${code}
  `);
  if (!row) return null;
  const wallet = row.wallet_id === null ? await ensureWallet(userId) : {
    id: row.wallet_id,
    user_id: userId,
    currency_id: row.currency_id,
    balance: row.balance,
    version: row.version,
    created_at: row.wallet_created_at,
    updated_at: row.wallet_updated_at,
    currency: {
      id: row.currency_id,
      code: row.currency_code,
      name: row.currency_name,
      symbol: row.currency_symbol,
      is_active: true,
      created_at: row.currency_created_at,
      updated_at: row.currency_updated_at,
    },
  };
  return {
    server_time: row.server_time,
    game: { id: row.game_id, code, name: row.game_name, status: row.game_status },
    runtime: {
      status: row.runtime_status,
      revision: row.revision,
      active_config_version_id: row.active_config_version_id,
      current_round: row.round_id === null ? null : {
        id: row.round_id,
        round_number: row.round_number,
        config_version_id: row.config_version_id,
        status: row.round_status,
        betting_started_at: row.betting_started_at,
        betting_ends_at: row.betting_ends_at,
        locked_at: row.locked_at,
        drawing_started_at: row.drawing_started_at,
        result_reveal_at: row.result_reveal_at,
        created_at: row.round_created_at,
      },
    },
    wallet,
  };
}

type BetRow = {
  id: string;
  round_id: string;
  amount: bigint;
  accepted_at: Date;
  client_request_id: string;
  option_id: string;
  code: string;
  name: string;
  image_url: string | null;
  display_order: number;
  is_enabled: boolean;
  payout_numerator: bigint;
  payout_denominator: bigint;
  outcome: SettlementOutcome | null;
  payout_amount: bigint;
  settled_at: Date;
};

function mapBet(b: BetRow) {
  return {
    id: b.id,
    round_id: b.round_id,
    amount: b.amount,
    accepted_at: b.accepted_at,
    option: {
      id: b.option_id, code: b.code, name: b.name, image_url: b.image_url,
      display_order: b.display_order, is_enabled: b.is_enabled,
    },
    settlement: b.outcome === null ? null : {
      outcome: b.outcome, payout_amount: b.payout_amount, settled_at: b.settled_at,
    },
  };
}

type SnapshotBet = ReturnType<typeof mapBet>;
type Multiplier = Pick<BetRow, 'payout_numerator' | 'payout_denominator'>;
export function readSnapshotBets(
  code: 'TEEN_PATTI', roundId: string, userId: string,
): Promise<Array<SnapshotBet & { client_request_id: string }>>;
export function readSnapshotBets(
  code: Exclude<GameCode, 'TEEN_PATTI'>, roundId: string, userId: string,
): Promise<Array<SnapshotBet & { option: Multiplier }>>;
export async function readSnapshotBets(code: GameCode, roundId: string, userId: string) {
  const prefix = tables[code];
  const teen = code === 'TEEN_PATTI';
  // Preserve the different player response contracts. Only Teen Patti
  // returns the caller's request ID. Other games include option multipliers.
  const extra = teen ? Prisma.sql`b.client_request_id` : Prisma.sql`o.payout_numerator, o.payout_denominator`;
  const rows = await prisma.$queryRaw<BetRow[]>(Prisma.sql`
    SELECT /* player-read */ b.id, b.round_id, b.amount, b.accepted_at, ${extra},
           o.id AS option_id, o.code, o.name, o.image_url, o.display_order, o.is_enabled,
           st.outcome::text, st.payout_amount, st.settled_at
      FROM ${Prisma.raw(prefix + '_bets')} b
      JOIN ${Prisma.raw(prefix + '_option_versions')} o ON o.id = b.option_version_id
      LEFT JOIN ${Prisma.raw(prefix + '_bet_settlements')} st ON st.bet_id = b.id
     WHERE b.round_id = ${roundId} AND b.user_id = ${userId}
     ORDER BY b.created_at ASC
  `);
  if (teen) {
    return rows.map((b) => ({ ...mapBet(b), client_request_id: b.client_request_id }));
  }
  return rows.map(mapMultiplierBet);
}

function mapMultiplierBet(b: BetRow) {
  const bet = mapBet(b);
  return {
    ...bet,
    option: {
      ...bet.option,
      payout_numerator: b.payout_numerator,
      payout_denominator: b.payout_denominator,
    },
  };
}

type Page = { skip: number; limit: number };
type BetHistoryItem = SnapshotBet & { round: { round_number: bigint; status: GreedyRoundStatus } };
type BetPage<T> = { total: number; items: T[] };

export function readPlayerBets(
  code: 'TEEN_PATTI', userId: string, page: Page,
): Promise<BetPage<BetHistoryItem>>;
export function readPlayerBets(
  code: Exclude<GameCode, 'TEEN_PATTI'>, userId: string, page: Page,
): Promise<BetPage<BetHistoryItem & { option: Multiplier }>>;
export async function readPlayerBets(code: GameCode, userId: string, page: Page) {
  const prefix = tables[code];
  const bets = Prisma.raw(prefix + '_bets');
  const teen = code === 'TEEN_PATTI';
  const multipliers = teen ? Prisma.empty : Prisma.sql`o.payout_numerator, o.payout_denominator,`;
  // Keep the index-backed count separate from the limited scan, inside the
  // same statement. An empty page still returns one row carrying the total.
  type Row = BetRow & { total: bigint; round_number: bigint; round_status: GreedyRoundStatus };
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT /* player-read */ c.total, b.id, b.round_id, b.amount, b.accepted_at,
           r.round_number, r.status::text AS round_status, ${multipliers}
           o.id AS option_id, o.code, o.name, o.image_url, o.display_order, o.is_enabled,
           st.outcome::text, st.payout_amount, st.settled_at
      FROM (SELECT count(*) AS total FROM ${bets} WHERE user_id = ${userId}) c
      LEFT JOIN (
        SELECT id, round_id, amount, accepted_at, created_at, option_version_id
          FROM ${bets}
         WHERE user_id = ${userId}
         ORDER BY created_at DESC
         LIMIT ${page.limit} OFFSET ${page.skip}
      ) b ON TRUE
      LEFT JOIN ${Prisma.raw(prefix + '_rounds')} r ON r.id = b.round_id
      LEFT JOIN ${Prisma.raw(prefix + '_option_versions')} o ON o.id = b.option_version_id
      LEFT JOIN ${Prisma.raw(prefix + '_bet_settlements')} st ON st.bet_id = b.id
     ORDER BY b.created_at DESC
  `);
  const items = rows.filter((b) => b.id !== null).map((b) => ({
    ...(teen ? mapBet(b) : mapMultiplierBet(b)),
    round: { round_number: b.round_number, status: b.round_status },
  }));
  return { total: Number(rows[0]?.total ?? 0n), items };
}
