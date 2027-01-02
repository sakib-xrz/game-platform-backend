import { betPhase } from '@/utils/bet-timing';
import { Prisma } from '@/generated/prisma/client';
import prisma from '@/lib/prisma';
import { resolveGameIdentitySync } from '@/modules/game-bot/bot-identity';
import { getLeaderboardDayWindow } from '@/modules/leaderboard/daily-leaderboard.helpers';
import { sha256 } from '@/utils/hash';
import type {
  GreedyBetPlacedPayload,
  GreedyPublicIdentity,
  GreedyTopWinner,
} from './greedy.types';

const GREEDY_PHASE_SEQUENCE: Record<string, number> = {
  created: 0,
  betting_open: 1,
  betting_locked: 2,
  result_ready: 3,
  drawing: 4,
  result_revealed: 5,
  settling: 6,
  settled: 7,
  closed: 8,
  cancelled: 9,
};

export const greedyPhaseSequence = (status: string): number =>
  GREEDY_PHASE_SEQUENCE[status] ?? 0;

/**
 * Deterministic RFC 4122 UUID derived from (userId, scope, clientRequestId).
 * Retrying or replaying the same clientRequestId always produces the same betId
 * and host-wallet idempotencyKey (`game-bet:{betId}`), preventing double debits.
 */
export const deterministicGreedyBetId = (
  userId: string,
  scope: string,
  clientRequestId: string,
): string => {
  const hex = sha256(`bet-id:v1|${userId}|${scope}|${clientRequestId}`);
  const timeLow = hex.slice(0, 8);
  const timeMid = hex.slice(8, 12);
  const timeHiAndVersion = `4${hex.slice(13, 16)}`;
  const variantNibble = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  const clockSeq = `${variantNibble}${hex.slice(17, 20)}`;
  const node = hex.slice(20, 32);
  return `${timeLow}-${timeMid}-${timeHiAndVersion}-${clockSeq}-${node}`;
};

/**
 * Computes the 1-based round number within the round's calendar day using the
 * exact same Asia/Dhaka day-boundary rule as Today's Leaderboard.
 * Anchoring the window to `roundCreatedAt` keeps a midnight-crossing round on
 * its creation day's number until the first post-midnight round opens as #1.
 */
export const computeGreedyDailyRoundNumber = async (
  params: {
    gameId: string;
    roundNumber: bigint;
    roundCreatedAt?: Date | null;
  },
  db: {
    greedyRound?: {
      count?: (args: {
        where: {
          game_id: string;
          created_at: { gte: Date; lt: Date };
          round_number: { lte: bigint };
        };
      }) => Promise<number>;
    };
  } = prisma,
): Promise<number> => {
  if (typeof db?.greedyRound?.count !== 'function') {
    return Number(params.roundNumber > 0n ? params.roundNumber : 1n);
  }
  const anchor = params.roundCreatedAt ?? new Date();
  const { from, to } = getLeaderboardDayWindow('today', anchor);
  const count = await db.greedyRound.count({
    where: {
      game_id: params.gameId,
      created_at: { gte: from, lt: to },
      round_number: { lte: params.roundNumber },
    },
  });
  return Math.max(1, count);
};

const RETRYABLE_POSTGRES_CODES = ['40001', '40P01'] as const;

export const isRetryableTransactionError = (error: unknown): boolean => {
  // A serialization abort at COMMIT can escape the pg adapter directly
  // instead of being wrapped as P2034. Do not retry ambiguous network errors.
  if (error instanceof Error && error.name === 'DriverAdapterError'
      && error.message === 'TransactionWriteConflict') return true;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === 'P2034') return true;
  if (error.code !== 'P2010') return false;

  // Driver-adapter raw queries surface PostgreSQL serialization failures as
  // P2010 rather than Prisma's P2034 transaction-conflict code. Inspect both
  // metadata (whose nesting varies by adapter version) and the stable rendered
  // database-code fragment so raw and model operations get identical retries.
  const details = `${JSON.stringify(error.meta ?? {})}\n${error.message}`;
  return RETRYABLE_POSTGRES_CODES.some(
    (code) =>
      details.includes(`"${code}"`) ||
      details.includes(`Code: \`${code}\``),
  );
};

const withTransactionRetry = async <T>(
  isolationLevel: Prisma.TransactionIsolationLevel,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  attempts = 4,
): Promise<T> => {
  let last_error: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      if (isolationLevel === Prisma.TransactionIsolationLevel.ReadCommitted) betPhase('beginTx');
      return await prisma.$transaction(fn, {
        isolationLevel,
        maxWait: 5000,
        timeout: 10000,
      });
    } catch (error) {
      last_error = error;
      if (isRetryableTransactionError(error) && attempt < attempts) {
        if (isolationLevel === Prisma.TransactionIsolationLevel.ReadCommitted) betPhase('retry');
        // A small jitter keeps simultaneous wallet updates from repeatedly
        // colliding again on the exact same retry boundary.
        await new Promise((resolve) =>
          setTimeout(resolve, attempt * 20 + Math.floor(Math.random() * 20)),
        );
        continue;
      }
      throw error;
    }
  }

  throw last_error;
};

export const withSerializableRetry = <T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  attempts = 4,
) => withTransactionRetry(Prisma.TransactionIsolationLevel.Serializable, fn, attempts);

// Only bet placement uses this path. Serialize the player's exposure checks
// across all API instances, even when Redis is unavailable. READ COMMITTED
// gives the next statement a fresh view after waiting for the prior tap.
// The round FOR SHARE barrier still excludes closing/settling the round.
// Independent players can insert into the same board without predicate-lock
// conflicts on the aggregate queries. Workers retain serializable isolation.
export const withBetTransaction = <T>(
  userId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
) => withTransactionRetry(Prisma.TransactionIsolationLevel.ReadCommitted, async (tx) => {
  betPhase('dbPlayerLock');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(7101, hashtext(${userId}))`;
  betPhase('idempotency');
  try {
    return await fn(tx);
  } finally {
    betPhase('endTx');
  }
});

export const calculatePayout = (
  amount: bigint,
  numerator: bigint,
  denominator: bigint,
): bigint => {
  if (denominator <= 0n) throw new Error('Invalid payout denominator');
  return (amount * numerator) / denominator;
};

/** Player-facing multiplier label, e.g. "8x" or "3/2x". */
export const formatPayoutMultiplier = (
  numerator: bigint | number | string,
  denominator: bigint | number | string,
): string => {
  try {
    const n = BigInt(numerator);
    const d = BigInt(denominator);
    if (d === 0n) return '—';
    if (n % d === 0n) return `${n / d}x`;
    return `${n.toString()}/${d.toString()}x`;
  } catch {
    return '—';
  }
};

type OptionWithPayout = {
  payout_numerator: bigint | number | string;
  payout_denominator: bigint | number | string;
};

export const withPayoutMultiplier = <T extends OptionWithPayout>(option: T) => ({
  ...option,
  payout_multiplier: formatPayoutMultiplier(
    option.payout_numerator,
    option.payout_denominator,
  ),
});

export const withPayoutMultipliers = <T extends OptionWithPayout>(
  options: T[],
) => options.map(withPayoutMultiplier);

/**
 * 0-based wheel index for the winning option. Callers must pass enabled
 * options already ordered by display_order ascending (same order the UI uses).
 */
export const winningOptionIndex = (
  options: Array<{ id: string }>,
  winning_option_id: string,
): number => {
  const index = options.findIndex((option) => option.id === winning_option_id);
  if (index < 0) {
    throw new Error('Winning option is not present in the enabled option list');
  }
  return index;
};

export type GreedyWinnerAggregateInput = {
  user_id: string;
  winning_stake: bigint;
  bet_count: number;
  first_bet_at: Date;
};

export type GreedyWinnerRanking = GreedyWinnerAggregateInput & {
  total_payout: bigint;
};

export type GreedyWinningBetInput = {
  user_id: string;
  amount: bigint;
  accepted_at: Date;
};

export type GreedySettlementBetInput = {
  id: string;
  amount: bigint;
  accepted_at: Date;
};

export type GreedyPayoutAllocation = {
  total_winning_stake: bigint;
  total_payout: bigint;
  payout_by_bet: Map<string, bigint>;
};

export const buildGreedyBetPlacedPayload = (
  bet: {
    id: string;
    round_id: string;
    option_id: string;
    amount: bigint;
    accepted_at: Date;
    total_amount: bigint;
    bet_count: number;
    first_bet_at: Date;
    last_bet_at: Date;
  },
  bettor: GreedyPublicIdentity,
): GreedyBetPlacedPayload => ({
  bet_id: bet.id,
  round_id: bet.round_id,
  option_id: bet.option_id,
  amount: bet.amount.toString(),
  accepted_at: bet.accepted_at.toISOString(),
  total_amount: bet.total_amount.toString(),
  bet_count: bet.bet_count,
  first_bet_at: bet.first_bet_at.toISOString(),
  last_bet_at: bet.last_bet_at.toISOString(),
  bettor,
});

/**
 * Ranking is deterministic across API and worker processes: gross payout
 * descending, earliest accepted winning bet ascending, then user id ascending.
 */
export const compareGreedyWinnerRankings = (
  left: GreedyWinnerRanking,
  right: GreedyWinnerRanking,
): number => {
  if (left.total_payout !== right.total_payout) {
    return left.total_payout > right.total_payout ? -1 : 1;
  }

  const accepted_at_difference =
    left.first_bet_at.getTime() - right.first_bet_at.getTime();
  if (accepted_at_difference !== 0) return accepted_at_difference;
  return left.user_id < right.user_id
    ? -1
    : left.user_id > right.user_id
      ? 1
      : 0;
};

export const rankGreedyWinnerAggregates = (
  aggregates: GreedyWinnerAggregateInput[],
  payout_numerator: bigint,
  payout_denominator: bigint,
  limit = 3,
): GreedyTopWinner[] =>
  aggregates
    .map((aggregate): GreedyWinnerRanking => ({
      ...aggregate,
      total_payout: calculatePayout(
        aggregate.winning_stake,
        payout_numerator,
        payout_denominator,
      ),
    }))
    .sort(compareGreedyWinnerRankings)
    .slice(0, Math.max(0, limit))
    .map((winner, index) => {
      const identity = resolveGameIdentitySync(winner.user_id);
      return {
        rank: index + 1,
        user_id: winner.user_id,
        display_name: identity.display_name,
        avatar_url: identity.avatar_url,
        winning_stake: winner.winning_stake.toString(),
        bet_count: winner.bet_count,
        total_payout: winner.total_payout.toString(),
        first_bet_at: winner.first_bet_at.toISOString(),
      };
    });

/** Aggregate all winning bet records per user before applying the multiplier. */
export const buildGreedyTopWinners = (
  bets: GreedyWinningBetInput[],
  payout_numerator: bigint,
  payout_denominator: bigint,
  limit = 3,
): GreedyTopWinner[] => {
  const users = new Map<string, GreedyWinnerAggregateInput>();

  for (const bet of bets) {
    const existing = users.get(bet.user_id);
    if (existing) {
      existing.winning_stake += bet.amount;
      existing.bet_count += 1;
      if (bet.accepted_at < existing.first_bet_at) {
        existing.first_bet_at = bet.accepted_at;
      }
      continue;
    }

    users.set(bet.user_id, {
      user_id: bet.user_id,
      winning_stake: bet.amount,
      bet_count: 1,
      first_bet_at: bet.accepted_at,
    });
  }

  return rankGreedyWinnerAggregates(
    [...users.values()],
    payout_numerator,
    payout_denominator,
    limit,
  );
};

/**
 * Applies payout math once to the user's aggregate winning stake. Individual
 * settlement rows receive their floor payout plus any remaining atomic units
 * in accepted-at/id order, so their sum always equals the wallet credit.
 */
export const allocateGreedyWinningBetPayouts = (
  bets: GreedySettlementBetInput[],
  payout_numerator: bigint,
  payout_denominator: bigint,
): GreedyPayoutAllocation => {
  const ordered_bets = [...bets].sort((left, right) => {
    const accepted_at_difference =
      left.accepted_at.getTime() - right.accepted_at.getTime();
    if (accepted_at_difference !== 0) return accepted_at_difference;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const total_winning_stake = ordered_bets.reduce(
    (total, bet) => total + bet.amount,
    0n,
  );
  const total_payout = calculatePayout(
    total_winning_stake,
    payout_numerator,
    payout_denominator,
  );
  const payout_by_bet = new Map<string, bigint>();
  let allocated_payout = 0n;

  for (const bet of ordered_bets) {
    const payout = calculatePayout(
      bet.amount,
      payout_numerator,
      payout_denominator,
    );
    payout_by_bet.set(bet.id, payout);
    allocated_payout += payout;
  }

  let rounding_remainder = total_payout - allocated_payout;
  if (rounding_remainder < 0n) {
    throw new Error('Aggregate Greedy payout is below allocated settlements');
  }
  for (const bet of ordered_bets) {
    if (rounding_remainder === 0n) break;
    payout_by_bet.set(bet.id, (payout_by_bet.get(bet.id) ?? 0n) + 1n);
    rounding_remainder -= 1n;
  }
  if (rounding_remainder !== 0n) {
    throw new Error('Greedy payout rounding remainder could not be allocated');
  }

  return { total_winning_stake, total_payout, payout_by_bet };
};
