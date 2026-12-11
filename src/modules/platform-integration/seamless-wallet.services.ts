import httpStatus from 'http-status';
import { randomUUID } from 'node:crypto';
import prisma from '@/lib/prisma';
import { Prisma, WalletLedgerType } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import { ensureWallet } from '@/modules/wallet/wallet.services';
import { redisClient } from '@/infrastructure/redis/redis.client';
import { logger } from '@/utils/logger';
import {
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

export type UserWalletContext = {
  isSeamless: boolean;
  platformApp?: SeamlessAppConfig;
  externalUserId?: string;
  localUserId: string;
};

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
        },
      },
    },
  });

  if (!user || !user.platform_app || user.platform_app.wallet_mode !== 'seamless') {
    const context: UserWalletContext = {
      isSeamless: false,
      localUserId: userId,
    };
    cacheUserContext(userId, context);
    return context;
  }

  const context: UserWalletContext = {
    isSeamless: true,
    platformApp: user.platform_app,
    externalUserId: user.external_user_id,
    localUserId: userId,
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
  const remoteBalance = await SeamlessWalletClient.getRemoteBalance(
    context.platformApp,
    context.externalUserId,
  );

  // While a debit or credit for this player is still in flight the host and
  // local figures legitimately differ; overwriting now would lose it.
  const in_flight = await prisma.seamlessWalletTransfer.count({
    where: { user_id: userId, status: { in: ['pending', 'processing'] } },
  });
  if (in_flight > 0) return wallet.balance;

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
};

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
  if (!prepaid || !redisClient.isReady) return fn();

  const key = `lock:seamless-bet:${userId}`;
  const token = randomUUID();
  let held = false;
  const deadline = Date.now() + BET_LOCK_WAIT_MS;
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
    if (held) {
      await redisClient
        .eval(RELEASE_LOCK_SCRIPT, { keys: [key], arguments: [token] })
        .catch((error) => logger.warn('seamless_bet_unlock_failed', { user_id: userId, error }));
    }
  }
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
  const context = await getUserWalletContext(params.userId);
  if (!context.isSeamless || !context.platformApp || !context.externalUserId) return null;

  // A retried/duplicate request is answered from its idempotency record
  // inside the transaction; it must never take a second host debit.
  const replay = await prisma.idempotencyRecord.findUnique({
    where: {
      user_id_scope_idempotency_key: {
        user_id: params.userId,
        scope: params.idempotencyScope,
        idempotency_key: params.clientRequestId,
      },
    },
    select: { id: true },
  });
  if (replay) return null;

  // Cheap, lock-free checks so bets the transaction would refuse are never
  // debited and then refunded. The transaction still re-checks everything
  // under the round lock.
  const tables = BET_ROUND_TABLES[params.roundTable];
  if (!tables) {
    throw new Error(`Unknown bet round table: ${params.roundTable}`);
  }
  const rows = await prisma.$queryRaw<
    Array<{
      open: boolean;
      min_bet: bigint;
      max_single_bet: bigint;
      max_round_bet: bigint;
      committed: bigint;
      in_flight: bigint;
    }>
  >(Prisma.sql`
    SELECT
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
          AND NOT EXISTS (
            SELECT 1 FROM ${Prisma.raw(tables.bets)} AS done
             WHERE done.id = transfer.reference_id
          )) AS in_flight
    FROM ${Prisma.raw(params.roundTable)} AS game_round
    JOIN ${Prisma.raw(tables.configs)} AS config
      ON config.id = game_round.config_version_id
    WHERE game_round.id = ${params.roundId}
  `);
  const round = rows[0];
  if (!round?.open) {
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

  let debitResult: { balanceAfter?: bigint; txId?: string };
  try {
    debitResult = await SeamlessWalletClient.debitRemoteBet(context.platformApp, {
      externalUserId: context.externalUserId,
      amount: params.amount,
      idempotencyKey,
      gameCode: params.gameCode,
      roundId: params.roundId,
    });
  } catch (error) {
    // 400 INSUFFICIENT_BALANCE / 403 WALLET_FROZEN are definitive refusals;
    // anything else stays pending for the reconciler.
    if (
      error instanceof AppError &&
      (error.statusCode === httpStatus.BAD_REQUEST || error.statusCode === httpStatus.FORBIDDEN)
    ) {
      await markSeamlessDebitRejected(idempotencyKey, error.message).catch(() => undefined);
    }
    throw error;
  }
  await markSeamlessDebitHostConfirmed(idempotencyKey, debitResult);
  return { idempotencyKey, balanceAfter: debitResult.balanceAfter, txId: debitResult.txId };
}

/** Mirror an already-confirmed host debit into the local wallet + ledger. */
async function recordSeamlessDebitLocally(
  tx: Prisma.TransactionClient,
  params: { userId: string; amount: bigint; betId: string; gameId: string; gameCode: string; clientRequestId: string },
  host_app_name: string,
  debit: { balanceAfter?: bigint; txId?: string },
) {
  const wallet = await ensureWallet(params.userId, tx);
  const balanceBefore = wallet.balance;
  const balanceAfter =
    debit.balanceAfter !== undefined
      ? debit.balanceAfter
      : balanceBefore >= params.amount
        ? balanceBefore - params.amount
        : 0n;

  const updated = await tx.wallet.update({
    where: { id: wallet.id },
    data: { balance: balanceAfter, version: { increment: 1 } },
  });

  const ledger = await tx.walletLedger.create({
    data: {
      wallet_id: wallet.id,
      user_id: params.userId,
      game_id: params.gameId,
      type: WalletLedgerType.bet_debit,
      amount: -params.amount,
      balance_before: balanceBefore,
      balance_after: balanceAfter,
      reference_type: `${params.gameCode}_bet`,
      reference_id: params.betId,
      idempotency_key: params.clientRequestId,
      metadata: { seamless: true, external_tx_id: debit.txId, host_app: host_app_name },
    },
  });

  return {
    walletId: wallet.id,
    balanceBefore,
    balanceAfter,
    version: updated.version,
    ledgerId: ledger.id,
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
    return recordSeamlessDebitLocally(tx, params, context.platformApp.app_name, params.prepaid);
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
      debitResult = await SeamlessWalletClient.debitRemoteBet(
        context.platformApp,
        {
          externalUserId: context.externalUserId,
          amount: params.amount,
          idempotencyKey,
          gameCode: params.gameCode,
          roundId: params.roundId,
        },
      );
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

  // Local wallet debit
  const walletRows = await tx.$queryRaw<
    Array<{
      id: string;
      balance_before: bigint;
      balance_after: bigint;
      version: number;
    }>
  >(Prisma.sql`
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

  const ledger = await tx.walletLedger.create({
    data: {
      wallet_id: debitedWallet.id,
      user_id: params.userId,
      game_id: params.gameId,
      type: WalletLedgerType.bet_debit,
      amount: -params.amount,
      balance_before: debitedWallet.balance_before,
      balance_after: debitedWallet.balance_after,
      reference_type: `${params.gameCode}_bet`,
      reference_id: params.betId,
      idempotency_key: params.clientRequestId,
    },
  });

  return {
    walletId: debitedWallet.id,
    balanceBefore: debitedWallet.balance_before,
    balanceAfter: debitedWallet.balance_after,
    version: debitedWallet.version,
    ledgerId: ledger.id,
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
