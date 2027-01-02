import { betPhase, preflightClosed, waitForBetWallet } from '@/utils/bet-timing';
import httpStatus from 'http-status';
import { randomUUID } from 'node:crypto';
import prisma from '@/lib/prisma';
import { Prisma, WalletLedgerType } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import { ensureWallet, WalletInitializationRequiredError } from '@/modules/wallet/wallet.services';
import { recordHostDebit, recordRouteTiming } from '@/utils/player-latency';
import { redisClient } from '@/infrastructure/redis/redis.client';
import { logger } from '@/utils/logger';
import {
  PLAYER_WALLET_LOCKED_MESSAGE,
  SeamlessAppConfig,
  SeamlessWalletClient,
} from './seamless-wallet.client';
import {
  enqueueSeamlessCredit,
  journalSeamlessDebit,
  markSeamlessDebitHostConfirmed,
  markSeamlessDebitRejected,
  seamlessKeys,
  type SeamlessCreditType,
} from './seamless-transfer.services';

export type PlayerBettingBlockStatus = {
  code: 'HOST_WALLET_LOCKED' | 'APP_DISABLED';
  reason: string;
};

export type UserWalletContext = {
  isSeamless: boolean;
  platformApp?: SeamlessAppConfig & { status?: string };
  externalUserId?: string;
  localUserId: string;
  userStatus?: string;
};

// Short-lived caches of host-reported lock state per player. The balance
// endpoint may report a lock flag; a debit refused as "locked" is the other
// source (Kotha live only reveals the lock at debit time). They are kept apart
// so a balance read without lock fields never clears a debit-time lock.
const BALANCE_LOCK_TTL_MS = 60_000;
const DEBIT_LOCK_TTL_MS = 30_000;
type LockEntry = { reason: string; expiresAt: number };
const hostBalanceLockCache = new Map<string, LockEntry>();
const hostDebitLockCache = new Map<string, LockEntry>();

const setLock = (
  cache: Map<string, LockEntry>,
  userId: string,
  locked: boolean,
  reason: string | null,
  ttlMs: number,
): void => {
  if (!locked) {
    cache.delete(userId);
    return;
  }
  cache.set(userId, {
    reason: reason || PLAYER_WALLET_LOCKED_MESSAGE,
    expiresAt: Date.now() + ttlMs,
  });
};

const readLock = (cache: Map<string, LockEntry>, userId: string): string | null => {
  const entry = cache.get(userId);
  if (!entry) return null;
  if (entry.expiresAt > Date.now()) return entry.reason;
  cache.delete(userId);
  return null;
};

export function recordHostBalanceLockState(
  userId: string,
  locked: boolean,
  reason: string | null = PLAYER_WALLET_LOCKED_MESSAGE,
): void {
  setLock(hostBalanceLockCache, userId, locked, reason, BALANCE_LOCK_TTL_MS);
}

export function recordHostDebitLockState(
  userId: string,
  locked: boolean,
  reason: string | null = PLAYER_WALLET_LOCKED_MESSAGE,
): void {
  setLock(hostDebitLockCache, userId, locked, reason, DEBIT_LOCK_TTL_MS);
}

export async function getPlayerBettingBlockStatus(
  userId: string,
): Promise<PlayerBettingBlockStatus | null> {
  const context = await getUserWalletContext(userId);
  if (
    context.userStatus === 'disabled' ||
    context.platformApp?.status === 'disabled'
  ) {
    return {
      code: 'APP_DISABLED',
      reason: 'Betting is disabled for this account.',
    };
  }
  const reason =
    readLock(hostDebitLockCache, userId) ?? readLock(hostBalanceLockCache, userId);
  return reason ? { code: 'HOST_WALLET_LOCKED', reason } : null;
}

// Small in-memory cache of each player's wallet mode / host app.
// Bounded (oldest entries evicted first) and short-lived, and cleared when an
// admin changes a platform app, so a secret rotation applies quickly.
const USER_APP_CACHE_TTL_MS = 30_000;
const USER_APP_CACHE_MAX_ENTRIES = 10_000;
const userAppCache = new Map<
  string,
  { context: UserWalletContext; expiresAt: number }
>();

const cacheUserContext = (userId: string, context: UserWalletContext): void => {
  userAppCache.delete(userId);
  userAppCache.set(userId, { context, expiresAt: Date.now() + USER_APP_CACHE_TTL_MS });
  while (userAppCache.size > USER_APP_CACHE_MAX_ENTRIES) {
    const oldest = userAppCache.keys().next().value;
    if (oldest === undefined) break;
    userAppCache.delete(oldest);
  }
};

export async function getUserWalletContext(
  userId: string,
): Promise<UserWalletContext> {
  const cached = userAppCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.context;
  }

  if (!prisma?.platformUser?.findUnique) {
    const context: UserWalletContext = {
      isSeamless: false,
      localUserId: userId,
    };
    return context;
  }

  const user = await prisma.platformUser.findUnique({
    where: { id: userId },
    select: {
      id: true,
      external_user_id: true,
      status: true,
      platform_app: {
        select: {
          id: true,
          app_name: true,
          app_key: true,
          package_name: true,
          wallet_mode: true,
          wallet_base_url: true,
          signing_secret: true,
          signing_secret_previous: true,
          status: true,
        },
      },
    },
  });

  if (!user || !user.platform_app || user.platform_app.wallet_mode !== 'seamless') {
    const context: UserWalletContext = {
      isSeamless: false,
      localUserId: userId,
      userStatus: user?.status,
      platformApp: user?.platform_app ?? undefined,
    };
    cacheUserContext(userId, context);
    return context;
  }

  const context: UserWalletContext = {
    isSeamless: true,
    platformApp: user.platform_app,
    externalUserId: user.external_user_id,
    localUserId: userId,
    userStatus: user.status,
  };

  cacheUserContext(userId, context);
  return context;
}

export function invalidateUserWalletCache(userId: string) {
  userAppCache.delete(userId);
}

/** Drop every cached wallet context (after a platform app is changed). */
export function invalidateAllUserWalletCache() {
  userAppCache.clear();
}

/**
 * Synchronizes user's balance from the host app if in seamless mode.
 */
export async function syncSeamlessUserBalance(userId: string): Promise<bigint> {
  const context = await getUserWalletContext(userId);
  if (!context.isSeamless || !context.platformApp || !context.externalUserId) {
    const wallet = await ensureWallet(userId);
    return wallet.balance;
  }

  const wallet = await ensureWallet(userId);
  let remoteBalance: bigint;
  if (typeof SeamlessWalletClient.getRemoteWalletInfo === 'function') {
    const info = await SeamlessWalletClient.getRemoteWalletInfo(
      context.platformApp,
      context.externalUserId,
    );
    recordHostBalanceLockState(userId, info.locked, info.lockReason);
    if (info.locked && info.balance === 0n && wallet.balance > 0n) {
      return wallet.balance;
    }
    remoteBalance = info.balance;
  } else {
    remoteBalance = await SeamlessWalletClient.getRemoteBalance(
      context.platformApp,
      context.externalUserId,
    );
  }

  // While a debit or credit for this player is still in flight the host and
  // local figures legitimately differ; overwriting now would lose it.
  // Use a fixed predicate so prepared statements can use the partial index.
  const in_flight = await prisma.$queryRaw<Array<{ present: number }>>`
    SELECT 1 AS present FROM seamless_wallet_transfers
    WHERE user_id = ${userId} AND status IN ('pending', 'processing')
    LIMIT 1`;
  if (in_flight.length) return wallet.balance;

  // Only overwrite if no bet/payout touched the wallet while we asked the host.
  const updated = await prisma.wallet.updateMany({
    where: { id: wallet.id, version: wallet.version },
    data: {
      balance: remoteBalance,
      version: { increment: 1 },
    },
  });
  if (updated.count === 0) {
    const current = await prisma.wallet.findUnique({ where: { id: wallet.id }, select: { balance: true } });
    return current?.balance ?? wallet.balance;
  }

  return remoteBalance;
}

/** Host debit already taken before the bet transaction started. */
export type PrepaidSeamlessDebit = {
  idempotencyKey: string;
  balanceAfter?: bigint;
  txId?: string;
  mirrorCheck?: MirrorCheck;
};

type MirrorCheck = { walletId: string; version: number; balanceAfter: bigint };
const mirrorTimers = new Map<string, NodeJS.Timeout>();

// A late debit reply can show an older, higher host balance. Check the
// display mirror only after the burst, outside the bet transaction. Never
// replay a debit, edit ledger entries, or apply a read over newer activity.
function scheduleMirrorCheck(userId: string, check: MirrorCheck) {
  clearTimeout(mirrorTimers.get(userId));
  const timer = setTimeout(() => {
    mirrorTimers.delete(userId);
    void verifyMirror(userId, check).catch(() => logger.warn('seamless_debit_mirror_check_failed'));
  }, 350);
  timer.unref();
  mirrorTimers.set(userId, timer);
}

async function verifyMirror(userId: string, check: MirrorCheck) {
  const context = await getUserWalletContext(userId);
  if (!context.isSeamless || !context.platformApp || !context.externalUserId) return;
  const info = await SeamlessWalletClient.getRemoteWalletInfo(context.platformApp, context.externalUserId, true);
  if (info.locked || info.balance === check.balanceAfter) return;
  await prisma.$transaction(async (tx) => {
    const changed = await tx.$executeRaw`
      UPDATE wallets SET balance = ${info.balance}, version = version + 1, updated_at = ${new Date()}
      WHERE id = ${check.walletId} AND user_id = ${userId}
        AND version = ${check.version} AND balance = ${check.balanceAfter}
        AND NOT EXISTS (
          SELECT 1 FROM seamless_wallet_transfers
          WHERE user_id = ${userId} AND status IN ('pending', 'processing')
        )`;
    if (changed !== 1) return;
    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'wallet', aggregate_id: check.walletId,
        event_type: 'wallet.balance.updated', socket_room: `user:${userId}`,
        payload: {
          wallet_id: check.walletId, balance: info.balance.toString(),
          wallet_version: check.version + 1, reason: 'seamless_balance_sync',
        },
      },
    });
  });
}

/** Round table -> the bet and config tables the pre-debit check reads. */
const BET_ROUND_TABLES: Record<string, { bets: string; configs: string }> = {
  greedy_rounds: { bets: 'greedy_bets', configs: 'greedy_config_versions' },
  greedy_classic_rounds: {
    bets: 'greedy_classic_bets',
    configs: 'greedy_classic_config_versions',
  },
  lucky_77_rounds: { bets: 'lucky_77_bets', configs: 'lucky_77_config_versions' },
  teen_patti_rounds: { bets: 'teen_patti_bets', configs: 'teen_patti_config_versions' },
};

/**
 * Seamless bets stop this long before betting_ends_at. The host debit takes
 * ~0.13s (p99 ~0.5s); a bet started later than this usually found the round
 * closed after the host had already taken the coins, and had to be reversed.
 */
export const SEAMLESS_BET_CLOSE_MARGIN_MS = 500;

/* ------------------------------------------------------------------ */
/* Per-player bet lock                                                 */
/* ------------------------------------------------------------------ */

const BET_LOCK_TTL_MS = 20_000;
const BET_LOCK_WAIT_MS = 4_000;
const BET_LOCK_POLL_MS = 15;
const RELEASE_LOCK_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const inProcessPlayerChains = new Map<string, Promise<unknown>>();

// Wake one local waiter immediately after release. The Redis ownership
// check is still mandatory for each turn across API processes. Both waits
// share the original deadline, including the existing timeout behavior.
type Release = () => void;
const localWaiters = new Map<string, Set<Release>>();

function takeLocalTurn(userId: string, deadline: number): Promise<Release | undefined> {
  const current = localWaiters.get(userId);
  const queue = current ?? new Set<Release>();
  const release = () => {
    const next = queue.values().next().value;
    if (!next) {
      localWaiters.delete(userId);
      return;
    }
    queue.delete(next);
    next();
  };
  if (!current) {
    localWaiters.set(userId, queue);
    return Promise.resolve(release);
  }
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timeout);
      resolve(release);
    };
    const timeout = setTimeout(() => {
      queue.delete(wake);
      resolve(undefined);
    }, Math.max(0, deadline - Date.now()));
    queue.add(wake);
  });
}

async function runWithRedisPlayerLock<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!redisClient?.isReady) return fn();

  const started = performance.now();
  const deadline = Date.now() + BET_LOCK_WAIT_MS;
  const release = await takeLocalTurn(userId, deadline);
  try {
    return await acquireRedisPlayerLock(userId, deadline, async () => {
      recordRouteTiming('bets/lock:wait', performance.now() - started);
      const transactionStart = performance.now();
      try {
        return await fn();
      } finally {
        recordRouteTiming('bets/lock:work', performance.now() - transactionStart);
      }
    });
  } finally {
    release?.();
  }
}

async function acquireRedisPlayerLock<T>(
  userId: string,
  deadline: number,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `lock:seamless-bet:${userId}`;
  const token = randomUUID();
  let held = false;
  try {
    for (;;) {
      const ok = await redisClient.set(key, token, {
        condition: 'NX',
        expiration: { type: 'PX', value: BET_LOCK_TTL_MS },
      });
      if (ok) {
        held = true;
        break;
      }
      if (Date.now() >= deadline) {
        logger.warn('seamless_bet_lock_wait_exceeded', { user_id: userId });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, BET_LOCK_POLL_MS));
    }
  } catch (error) {
    logger.warn('seamless_bet_lock_failed', { user_id: userId, error });
  }

  try {
    return await fn();
  } finally {
    betPhase('response');
    if (held) {
      await redisClient
        .eval(RELEASE_LOCK_SCRIPT, { keys: [key], arguments: [token] })
        .catch((error) => logger.warn('seamless_bet_unlock_failed', { user_id: userId, error }));
    }
  }
}

/**
 * Serializes all bet attempts (pre-debit + DB transaction) for a single player
 * so concurrent double-clicks or retries never race host debits or exposure checks.
 */
export async function withPlayerBetLock<T>(
  userId: string,
  fn: () => Promise<T>,
): Promise<T> {
  betPhase('requestLock');
  const previous = inProcessPlayerChains.get(userId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => runWithRedisPlayerLock(userId, fn));
  const tracked = next.finally(() => {
    if (inProcessPlayerChains.get(userId) === tracked) {
      inProcessPlayerChains.delete(userId);
    }
  });
  inProcessPlayerChains.set(userId, tracked);
  // The caller must handle the promise created by finally as well as the
  // underlying rejection, e.g. a normal round-closed response.
  return tracked;
}

/**
 * Runs a seamless player's bet transaction one at a time per player.
 * Simultaneous bets of the same player collided in the serializable
 * transaction after the host had already taken the coins, and were reversed.
 *
 * The host debit is already taken when this runs, so it never refuses a bet:
 * if Redis is down or the wait runs out, the transaction runs unlocked
 * (the previous behaviour). No-op when nothing was pre-debited.
 */
export async function withSeamlessBetLock<T>(
  userId: string,
  prepaid: PrepaidSeamlessDebit | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!prepaid) return fn();
  betPhase('playerLock');
  const result = await runWithRedisPlayerLock(userId, fn);
  if (prepaid.mirrorCheck) scheduleMirrorCheck(userId, prepaid.mirrorCheck);
  return result;
}

/**
 * Takes the host-wallet debit for a bet BEFORE the serializable bet
 * transaction, so no HTTP call ever runs while the transaction holds the
 * round lock (host debit + lookup can take ~12s, the transaction times out
 * at 10s).
 *
 * Returns null when no debit is needed here (local wallet, or a replay of a
 * request that already has an idempotency record). If the bet transaction
 * later fails, compensateFailedSeamlessBet gives the coins back.
 */
export async function preDebitSeamlessBet(params: {
  userId: string;
  amount: bigint;
  betId: string;
  gameCode: string;
  roundId: string;
  roundTable: string;
  idempotencyScope: string;
  clientRequestId: string;
}): Promise<PrepaidSeamlessDebit | null> {
  betPhase('preflight');
  const context = await getUserWalletContext(params.userId);
  if (context.userStatus === 'disabled' || context.platformApp?.status === 'disabled') {
    throw new AppError(
      httpStatus.FORBIDDEN,
      'Betting is disabled for this account.',
      undefined,
      'APP_DISABLED',
    );
  }
  if (!context.isSeamless || !context.platformApp || !context.externalUserId) return null;

  const idempotencyKey = seamlessKeys.betDebit(params.betId);
  // Cheap, lock-free checks so bets the transaction would refuse are never
  // debited and then refunded. The transaction still re-checks everything
  // under the round lock.
  const tables = BET_ROUND_TABLES[params.roundTable];
  if (!tables) {
    throw new Error(`Unknown bet round table: ${params.roundTable}`);
  }
  type RoundCheck = {
    open: boolean | null;
    open_status: boolean | null;
    remaining_ms: number | null;
    min_bet: bigint;
    max_single_bet: bigint;
    max_round_bet: bigint;
    committed: bigint;
    in_flight: bigint;
  };
  const checkRound = Prisma.sql`
    SELECT
      game_round.status::text = 'betting_open' AS open_status,
      (EXTRACT(EPOCH FROM (game_round.betting_ends_at - CURRENT_TIMESTAMP)) * 1000)::float8 AS remaining_ms,
      (game_round.status::text = 'betting_open'
        AND game_round.betting_ends_at > CURRENT_TIMESTAMP
          + make_interval(secs => ${SEAMLESS_BET_CLOSE_MARGIN_MS / 1000})) AS open,
      config.min_bet,
      config.max_single_bet,
      config.max_round_bet,
      (SELECT COALESCE(SUM(bet.amount), 0)::bigint
         FROM ${Prisma.raw(tables.bets)} AS bet
        WHERE bet.round_id = game_round.id AND bet.user_id = ${params.userId}) AS committed,
      (SELECT COALESCE(SUM(transfer.amount), 0)::bigint
         FROM seamless_wallet_transfers AS transfer
        WHERE transfer.user_id = ${params.userId}
          AND transfer.created_at > CURRENT_TIMESTAMP - interval '1 hour'
          AND transfer.round_id = game_round.id
          AND transfer.direction = 'debit'
          AND transfer.status = 'pending'
          AND transfer.idempotency_key <> ${idempotencyKey}
          AND NOT EXISTS (
            SELECT 1 FROM ${Prisma.raw(tables.bets)} AS done
             WHERE done.id = transfer.reference_id
          )) AS in_flight
    FROM ${Prisma.raw(params.roundTable)} AS game_round
    JOIN ${Prisma.raw(tables.configs)} AS config
      ON config.id = game_round.config_version_id
    WHERE game_round.id = ${params.roundId}
  `;

  // A single row survives a missing/expired round so an earlier request can
  // still be replayed or recovered before applying the current betting gate.
  type Preflight = RoundCheck & {
    replay: boolean;
    status: string | null;
    host_confirmed_at: Date | null;
    host_balance_after: bigint | null;
    host_tx_id: string | null;
  };
  const [existingTransfer] = await prisma.$queryRaw<Preflight[]>(Prisma.sql`
    SELECT /* player-read */ (i.id IS NOT NULL) AS replay,
           t.status::text, t.host_confirmed_at, t.host_balance_after, t.host_tx_id, gate.*
      FROM (SELECT 1) AS request
      LEFT JOIN idempotency_records i
        ON i.user_id = ${params.userId} AND i.scope = ${params.idempotencyScope}
       AND i.idempotency_key = ${params.clientRequestId}
      LEFT JOIN seamless_wallet_transfers t ON t.idempotency_key = ${idempotencyKey}
      LEFT JOIN (${checkRound}) gate ON TRUE
  `);
  if (existingTransfer?.replay) return null;
  let round: RoundCheck | undefined = existingTransfer;
  if (existingTransfer?.status != null) {
    // A retry of an attempt that was already closed (refused, voided by the
    // reconciler, or refunded) must never send the same debit again: the
    // journal row could no longer track it and wallet/ledger would diverge.
    if (existingTransfer.status !== 'pending') {
      throw new AppError(
        httpStatus.CONFLICT,
        'This bet attempt was already closed without a bet. Please place the bet again.',
        undefined,
        'DUPLICATE',
      );
    }
    if (existingTransfer.host_confirmed_at) {
      return {
        idempotencyKey,
        balanceAfter: existingTransfer.host_balance_after ?? undefined,
        txId: existingTransfer.host_tx_id ?? undefined,
      };
    }
    const lookup = await waitForBetWallet(SeamlessWalletClient.checkRemoteTransaction(
      context.platformApp,
      idempotencyKey,
    ));
    if (lookup.status === 'FOUND') {
      betPhase('confirmation');
      await markSeamlessDebitHostConfirmed(idempotencyKey, {});
      return { idempotencyKey };
    }
    // Host lookup may take seconds. Re-read both the deadline and exposure
    // before any new charge, just as on the original recovery path.
    [round] = await prisma.$queryRaw<RoundCheck[]>(checkRound);
  }

  if (!round?.open) {
    preflightClosed(existingTransfer?.status != null, round?.open_status, round?.remaining_ms);
    throw new AppError(httpStatus.CONFLICT, 'Betting is closed for this round');
  }
  if (params.amount < round.min_bet || params.amount > round.max_single_bet) {
    throw new AppError(
      httpStatus.BAD_REQUEST,
      `Bet must be between ${round.min_bet.toString()} and ${round.max_single_bet.toString()}`,
    );
  }
  // in_flight = this player's other bets in this round whose host debit is
  // taken or underway but whose bet has not committed yet.
  if (round.committed + round.in_flight + params.amount > round.max_round_bet) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Maximum round bet limit exceeded');
  }

  betPhase('journal');
  await journalSeamlessDebit({
    idempotency_key: idempotencyKey,
    platform_app_id: context.platformApp.id,
    user_id: params.userId,
    external_user_id: context.externalUserId,
    amount: params.amount,
    game_code: params.gameCode,
    round_id: params.roundId,
    bet_id: params.betId,
  });

  let debitResult: { balanceAfter?: bigint; txId?: string };
  const hostStart = performance.now();
  try {
    debitResult = await waitForBetWallet(SeamlessWalletClient.debitRemoteBet(context.platformApp, {
      externalUserId: context.externalUserId,
      amount: params.amount,
      idempotencyKey,
      gameCode: params.gameCode,
      roundId: params.roundId,
    }));
  } catch (error) {
    recordHostDebit('failure', performance.now() - hostStart);
    // 400 / 403 refusals (insufficient balance, locked wallet/diamonds, invalid user)
    // are definitive refusals: void the journal row immediately so it never clogs in_flight.
    if (
      error instanceof AppError &&
      (error.statusCode === httpStatus.BAD_REQUEST || error.statusCode === httpStatus.FORBIDDEN)
    ) {
      await markSeamlessDebitRejected(idempotencyKey, error.message).catch(() => undefined);
    }
    if (error instanceof AppError && error.code === 'HOST_WALLET_LOCKED') {
      recordHostDebitLockState(params.userId, true, error.message);
    }
    throw error;
  }
  recordHostDebit('success', performance.now() - hostStart);
  // A successful debit proves the host wallet is unlocked.
  recordHostBalanceLockState(params.userId, false);
  recordHostDebitLockState(params.userId, false);
  betPhase('confirmation');
  await markSeamlessDebitHostConfirmed(idempotencyKey, debitResult);
  return { idempotencyKey, balanceAfter: debitResult.balanceAfter, txId: debitResult.txId };
}

/** Mirror an already-confirmed host debit into the local wallet + ledger. */
async function recordSeamlessDebitLocally(
  tx: Prisma.TransactionClient,
  params: { userId: string; amount: bigint; betId: string; gameId: string; gameCode: string; roundId: string; clientRequestId: string },
  host_app_name: string,
  debit: { balanceAfter?: bigint; txId?: string },
) {
  const ledgerId = randomUUID();
  const metadata = JSON.stringify({
    seamless: true, external_tx_id: debit.txId, host_app: host_app_name,
  });
  // The journal and host confirmation are durable before this transaction.
  // Only a matching confirmed debit can fund a bet. Commit its completion,
  // the mirror and its ledger entry with the bet, or roll back all four.
  const [row] = await tx.$queryRaw<Array<{
    wallet_id: string; balance_before: bigint; balance_after: bigint; version: number;
  }>>(Prisma.sql`
    /* bet-write */ WITH confirmed AS (
      UPDATE seamless_wallet_transfers
         SET status = 'completed', completed_at = statement_timestamp(), updated_at = statement_timestamp()
       WHERE idempotency_key = ${seamlessKeys.betDebit(params.betId)}
         AND direction = 'debit' AND status = 'pending' AND host_confirmed_at IS NOT NULL
         AND reference_id = ${params.betId} AND user_id = ${params.userId}
         AND amount = ${params.amount} AND game_code = ${params.gameCode}
         AND round_id = ${params.roundId}
       RETURNING user_id
    ), locked AS (
      SELECT w.id, w.balance FROM wallets w
      JOIN currencies c ON c.id = w.currency_id
      JOIN confirmed d ON d.user_id = w.user_id
      WHERE c.code = 'COIN' AND c.is_active
      FOR UPDATE OF w
    ), changed AS (
      UPDATE wallets w SET
        balance = COALESCE(${debit.balanceAfter ?? null}::bigint,
                           GREATEST(0::bigint, locked.balance - ${params.amount})),
        version = w.version + 1, updated_at = statement_timestamp()
      FROM locked WHERE w.id = locked.id
      RETURNING w.id, locked.balance AS balance_before, w.balance AS balance_after, w.version
    ), ledger AS (
      INSERT INTO wallet_ledger (id, wallet_id, user_id, game_id, type, amount,
        balance_before, balance_after, reference_type, reference_id, idempotency_key, metadata)
      SELECT ${ledgerId}, id, ${params.userId}, ${params.gameId}, 'bet_debit', ${-params.amount},
             balance_before, balance_after, ${params.gameCode + '_bet'}, ${params.betId},
             ${params.clientRequestId}, ${metadata}::jsonb
      FROM changed RETURNING wallet_id
    )
    SELECT ledger.wallet_id, changed.balance_before, changed.balance_after, changed.version
    FROM confirmed LEFT JOIN changed ON TRUE LEFT JOIN ledger ON ledger.wallet_id = changed.id
  `);
  if (!row) throw new AppError(httpStatus.CONFLICT, 'No matching confirmed wallet debit');
  if (!row.wallet_id) throw new WalletInitializationRequiredError();
  return {
    walletId: row.wallet_id, balanceBefore: row.balance_before, balanceAfter: row.balance_after,
    version: row.version, ledgerId,
  };
}

/**
 * Executes a bet debit. If the user is connected to a seamless wallet,
 * calls the host app's debit endpoint before accepting the bet.
 */
export async function processSeamlessBetDebit(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    amount: bigint;
    betId: string;
    gameId: string;
    gameCode: string;
    roundId: string;
    clientRequestId: string;
    /** Debit already taken by preDebitSeamlessBet: skip the HTTP call. */
    prepaid?: PrepaidSeamlessDebit | null;
  },
): Promise<{
  walletId: string;
  balanceBefore: bigint;
  balanceAfter: bigint;
  version: number;
  ledgerId: string;
}> {
  const context = await getUserWalletContext(params.userId);

  if (context.isSeamless && context.platformApp && context.externalUserId && params.prepaid) {
    const recorded = await recordSeamlessDebitLocally(tx, params, context.platformApp.app_name, params.prepaid);
    params.prepaid.mirrorCheck = params.prepaid.balanceAfter !== undefined && recorded.balanceAfter >= recorded.balanceBefore
      ? { walletId: recorded.walletId, version: recorded.version, balanceAfter: recorded.balanceAfter }
      : undefined;
    return recorded;
  }

  if (context.isSeamless && context.platformApp && context.externalUserId) {
    // 1. Journal the debit BEFORE calling the host (own autocommit statement).
    //    If the bet transaction later fails, this row is how we find the
    //    coins the host already took and give them back.
    //    betId is stable across serializable retries of the bet transaction,
    //    so every retry re-sends the SAME idempotencyKey (no double debit).
    const idempotencyKey = seamlessKeys.betDebit(params.betId);
    await journalSeamlessDebit({
      idempotency_key: idempotencyKey,
      platform_app_id: context.platformApp.id,
      user_id: params.userId,
      external_user_id: context.externalUserId,
      amount: params.amount,
      game_code: params.gameCode,
      round_id: params.roundId,
      bet_id: params.betId,
    });

    // 2. Debit from 3rd-party host app
    let debitResult: { balanceAfter?: bigint; txId?: string };
    try {
      debitResult = await waitForBetWallet(SeamlessWalletClient.debitRemoteBet(
        context.platformApp,
        {
          externalUserId: context.externalUserId,
          amount: params.amount,
          idempotencyKey,
          gameCode: params.gameCode,
          roundId: params.roundId,
        },
      ));
    } catch (error) {
      // 400 INSUFFICIENT_BALANCE / 403 WALLET_FROZEN are definitive refusals.
      // Anything else (timeout, 5xx) is ambiguous and stays pending for the
      // reconciler, which asks the host and reverses if the debit landed.
      if (
        error instanceof AppError &&
        (error.statusCode === httpStatus.BAD_REQUEST ||
          error.statusCode === httpStatus.FORBIDDEN)
      ) {
        await markSeamlessDebitRejected(idempotencyKey, error.message).catch(
          () => undefined,
        );
      }
      throw error;
    }
    await markSeamlessDebitHostConfirmed(idempotencyKey, debitResult);

    // 3. Mirror into the local wallet + ledger
    return recordSeamlessDebitLocally(tx, params, context.platformApp.app_name, debitResult);
  }

  // A host-funded request must never fall through to a second local
  // charge after a wallet configuration change.
  if (params.prepaid) throw new AppError(httpStatus.CONFLICT, 'No matching confirmed wallet debit');

  const ledgerId = randomUUID();
  const walletRows = await tx.$queryRaw<
    Array<{
      id: string;
      balance_before: bigint;
      balance_after: bigint;
      version: number;
    }>
  >(Prisma.sql`
    /* bet-write */ WITH changed AS (
      UPDATE wallets AS wallet
      SET
        balance = wallet.balance - ${params.amount},
        version = wallet.version + 1,
        updated_at = CURRENT_TIMESTAMP
      FROM currencies AS currency
      WHERE wallet.user_id = ${params.userId}
        AND wallet.currency_id = currency.id
        AND currency.code = 'COIN'
        AND currency.is_active = TRUE
        AND wallet.balance >= ${params.amount}
      RETURNING
        wallet.id,
        wallet.balance + ${params.amount} AS balance_before,
        wallet.balance AS balance_after,
        wallet.version
    ), ledger AS (
      INSERT INTO wallet_ledger (id, wallet_id, user_id, game_id, type, amount,
        balance_before, balance_after, reference_type, reference_id, idempotency_key)
      SELECT ${ledgerId}, id, ${params.userId}, ${params.gameId}, 'bet_debit', ${-params.amount},
             balance_before, balance_after, ${params.gameCode + '_bet'}, ${params.betId},
             ${params.clientRequestId}
      FROM changed RETURNING wallet_id
    )
    SELECT changed.* FROM changed JOIN ledger ON ledger.wallet_id = changed.id
  `);

  const debitedWallet = walletRows[0];
  if (!debitedWallet) {
    const wallet = await tx.wallet.findFirst({
      where: {
        user_id: params.userId,
        currency: { code: 'COIN', is_active: true },
      },
      select: { balance: true },
    });
    if (!wallet) {
      throw new AppError(httpStatus.NOT_FOUND, 'Player wallet not initialized');
    }
    if (wallet.balance >= params.amount) {
      throw new AppError(
        httpStatus.CONFLICT,
        'Wallet balance changed; retry the bet',
      );
    }
    throw new AppError(httpStatus.BAD_REQUEST, 'Insufficient wallet balance');
  }

  return {
    walletId: debitedWallet.id,
    balanceBefore: debitedWallet.balance_before,
    balanceAfter: debitedWallet.balance_after,
    version: debitedWallet.version,
    ledgerId,
  };
}

/**
 * Queues a host-wallet credit inside the caller's settlement/refund
 * transaction when the player belongs to a seamless app. No-op for local
 * wallets and bots. Delivery happens after commit (see seamless-transfer).
 */
export async function queueSeamlessCreditIfNeeded(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    amount: bigint;
    type: SeamlessCreditType;
    idempotencyKey: string;
    gameCode: string;
    roundId: string;
    referenceId?: string;
  },
): Promise<boolean> {
  if (params.amount <= 0n) return false;
  const context = await getUserWalletContext(params.userId);
  if (!context.isSeamless || !context.platformApp || !context.externalUserId) {
    return false;
  }
  await enqueueSeamlessCredit(
    tx,
    {
      platform_app_id: context.platformApp.id,
      external_user_id: context.externalUserId,
    },
    {
      idempotency_key: params.idempotencyKey,
      type: params.type,
      user_id: params.userId,
      amount: params.amount,
      game_code: params.gameCode,
      round_id: params.roundId,
      reference_id: params.referenceId ?? params.roundId,
    },
  );
  return true;
}

/**
 * Credits a round payout to the local (mirror) wallet and, for seamless
 * players, queues the same payout to the host wallet in the same transaction.
 * No HTTP happens inside the serializable settlement transaction.
 */
export async function processSeamlessPayoutCredit(
  tx: Prisma.TransactionClient,
  params: {
    userId: string;
    amount: bigint;
    gameId: string;
    gameCode: string;
    roundId: string;
    referenceType: string;
  },
): Promise<{
  walletId: string;
  balanceBefore: bigint;
  balanceAfter: bigint;
  walletVersion: number;
  ledgerId: string;
}> {
  const idempotencyKey = seamlessKeys.roundPayout(params.roundId, params.userId);
  const queued = await queueSeamlessCreditIfNeeded(tx, {
    userId: params.userId,
    amount: params.amount,
    type: 'game_payout',
    idempotencyKey,
    gameCode: params.gameCode,
    roundId: params.roundId,
  });

  const wallet = await ensureWallet(params.userId, tx);
  const updatedWallet = await tx.wallet.update({
    where: { id: wallet.id },
    data: {
      balance: { increment: params.amount },
      version: { increment: 1 },
    },
  });

  const ledger = await tx.walletLedger.create({
    data: {
      wallet_id: wallet.id,
      user_id: params.userId,
      game_id: params.gameId,
      type: WalletLedgerType.win_credit,
      amount: params.amount,
      balance_before: wallet.balance,
      balance_after: updatedWallet.balance,
      reference_type: params.referenceType,
      reference_id: params.roundId,
      ...(queued
        ? { metadata: { seamless: true, host_credit_key: idempotencyKey } }
        : {}),
    },
  });

  return {
    walletId: wallet.id,
    balanceBefore: wallet.balance,
    balanceAfter: updatedWallet.balance,
    walletVersion: updatedWallet.version,
    ledgerId: ledger.id,
  };
}
