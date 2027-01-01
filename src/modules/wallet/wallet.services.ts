import httpStatus from 'http-status';
import { isApprovalExempt } from '@/modules/admin/admin.permissions';
import { randomUUID } from 'node:crypto';
import { AdminApprovalStatus, AuditActorType, Prisma, WalletLedgerType } from '@/generated/prisma/client';
import AppError from '@/errors/app-error';
import prisma from '@/lib/prisma';
import { getPagination } from '@/utils/pagination';
import type { AdminAdjustWalletBody } from './wallet.validation';
import type { WalletBalanceUpdatedPayload } from './wallet.types';
import type { AdminAuditContext } from '@/modules/admin/admin.services';
import { createPendingApproval, markApprovalApplied, verifyApprovalPayloadHash } from '@/modules/admin/admin-approval.services';
import { getUserWalletContext } from '@/modules/platform-integration/seamless-wallet.services';
import { SeamlessWalletClient, type SeamlessAppConfig } from '@/modules/platform-integration/seamless-wallet.client';
import {
  ADMIN_ADJUSTMENT_GAME_CODE,
  dispatchSeamlessCreditNow,
  enqueueSeamlessCredit,
  journalSeamlessDebit,
  markSeamlessDebitCompleted,
  markSeamlessDebitHostConfirmed,
  markSeamlessDebitRejected,
  seamlessKeys,
} from '@/modules/platform-integration/seamless-transfer.services';

const DEFAULT_CURRENCY_CODE = 'COIN';

export class WalletInitializationRequiredError extends Error {
  constructor() {
    super('Player wallet must be initialized before retrying the operation');
    this.name = 'WalletInitializationRequiredError';
  }
}

const getCurrency = async (tx: Prisma.TransactionClient = prisma) => {
  const currency = await tx.currency.findUnique({
    where: { code: DEFAULT_CURRENCY_CODE },
  });
  if (!currency || !currency.is_active) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Game currency is unavailable');
  }
  return currency;
};

export const ensureWallet = async (
  user_id: string,
  tx: Prisma.TransactionClient = prisma,
) => {
  const existing = await tx.wallet.findFirst({
    where: activeWalletFilter(user_id),
    include: { currency: true },
  });
  return existing ?? initializeWallet(user_id, tx);
};

function activeWalletFilter(user_id: string) {
  return { user_id, currency: { code: DEFAULT_CURRENCY_CODE, is_active: true } };
}

// A confirmed host debit only needs the local ID and previous balance.
// Avoid fetching the currency relation a second time inside the round lock.
export async function walletForDebit(user_id: string, tx: Prisma.TransactionClient) {
  const existing = await tx.wallet.findFirst({
    where: activeWalletFilter(user_id),
    select: { id: true, balance: true },
  });
  return existing ?? initializeWallet(user_id, tx);
}

const initializeWallet = async (user_id: string, tx: Prisma.TransactionClient) => {
  // The cold path is one atomic statement. A Prisma currency lookup + create +
  // relation fetch adds three remote-database round trips to a player's first
  // snapshot, and a normal upsert can race concurrent first requests.
  const initialized = await tx.$queryRaw<Array<{
    wallet_id: string;
    user_id: string;
    currency_id: string;
    balance: bigint;
    version: number;
    wallet_created_at: Date;
    wallet_updated_at: Date;
    currency_code: string;
    currency_name: string;
    currency_symbol: string | null;
    currency_is_active: boolean;
    currency_created_at: Date;
    currency_updated_at: Date;
  }>>(Prisma.sql`
    WITH initialized_wallet AS (
      INSERT INTO wallets (id, user_id, currency_id, updated_at)
      SELECT
        ${randomUUID()},
        ${user_id},
        currency.id,
        CURRENT_TIMESTAMP
      FROM currencies AS currency
      WHERE currency.code = ${DEFAULT_CURRENCY_CODE}
        AND currency.is_active = TRUE
      ON CONFLICT (user_id, currency_id)
      DO UPDATE SET user_id = EXCLUDED.user_id
      RETURNING *
    )
    SELECT
      wallet.id AS wallet_id,
      wallet.user_id,
      wallet.currency_id,
      wallet.balance,
      wallet.version,
      wallet.created_at AS wallet_created_at,
      wallet.updated_at AS wallet_updated_at,
      currency.code AS currency_code,
      currency.name AS currency_name,
      currency.symbol AS currency_symbol,
      currency.is_active AS currency_is_active,
      currency.created_at AS currency_created_at,
      currency.updated_at AS currency_updated_at
    FROM initialized_wallet AS wallet
    JOIN currencies AS currency ON currency.id = wallet.currency_id
  `);
  const row = initialized[0];
  if (!row) {
    throw new AppError(
      httpStatus.SERVICE_UNAVAILABLE,
      'Game currency is unavailable',
    );
  }

  return {
    id: row.wallet_id,
    user_id: row.user_id,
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
      is_active: row.currency_is_active,
      created_at: row.currency_created_at,
      updated_at: row.currency_updated_at,
    },
  };
};

export const withWalletInitializationRetry = async <T>(
  user_id: string,
  operation: () => Promise<T>,
  initialize: (target_user_id: string) => Promise<unknown> = ensureWallet,
): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof WalletInitializationRequiredError)) throw error;
  }

  // Initialization must commit outside the failed bet transaction. Retrying
  // exactly once prevents a missing-wallet rollback loop while keeping the
  // existing-wallet path free of an additional preflight query.
  await initialize(user_id);
  return operation();
};

const getMyWallet = async (user_id: string) => ensureWallet(user_id);

const getTransactions = async (user_id: string, page = 1, limit = 20) => {
  const wallet = await ensureWallet(user_id);
  const pagination = getPagination(page, limit);
  const [items, total] = await prisma.$transaction([
    prisma.walletLedger.findMany({
      where: { wallet_id: wallet.id },
      orderBy: { created_at: 'desc' },
      skip: pagination.skip,
      take: pagination.limit,
    }),
    prisma.walletLedger.count({ where: { wallet_id: wallet.id } }),
  ]);
  return { items, total, ...pagination };
};

type AdminWalletRow = {
  id: string;
  user_id: string;
  balance: bigint;
  version: number;
  created_at: Date;
  updated_at: Date;
  currency_code: string;
  currency_name: string;
  currency_symbol: string | null;
  display_name: string | null;
  external_user_id: string | null;
  app_id: string | null;
  app_name: string | null;
  wallet_mode: string | null;
};

/**
 * Wallets for the admin balance page, newest activity first. A wallet's
 * user_id is the platform user's id, so each row carries the player's name,
 * host app and the id that app knows them by. Search matches that host-app
 * id, the name or the internal id; platform_app_id narrows to one app.
 */
const listAdminWallets = async (search = '', page = 1, limit = 20, platform_app_id = '') => {
  const pagination = getPagination(page, limit);
  const term = search.trim();
  const pattern = `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  const filters: Prisma.Sql[] = [Prisma.sql`c.code = ${DEFAULT_CURRENCY_CODE}`];
  if (term) {
    filters.push(Prisma.sql`(w.user_id ILIKE ${pattern} OR pu.external_user_id ILIKE ${pattern} OR pu.display_name ILIKE ${pattern})`);
  }
  if (platform_app_id.trim()) filters.push(Prisma.sql`pu.platform_app_id = ${platform_app_id.trim()}`);
  const where = Prisma.join(filters, ' AND ');
  const from = Prisma.sql`
    FROM wallets w
    JOIN currencies c ON c.id = w.currency_id
    LEFT JOIN platform_users pu ON pu.id = w.user_id
    LEFT JOIN platform_apps pa ON pa.id = pu.platform_app_id`;

  const [rows, counted] = await Promise.all([
    prisma.$queryRaw<AdminWalletRow[]>`
      SELECT w.id, w.user_id, w.balance, w.version, w.created_at, w.updated_at,
             c.code AS currency_code, c.name AS currency_name, c.symbol AS currency_symbol,
             pu.display_name, pu.external_user_id, pa.id AS app_id, pa.app_name, pa.wallet_mode
      ${from}
      WHERE ${where}
      ORDER BY w.updated_at DESC, w.user_id ASC
      LIMIT ${pagination.limit} OFFSET ${pagination.skip}`,
    prisma.$queryRaw<Array<{ total: bigint }>>`SELECT COUNT(*)::bigint AS total ${from} WHERE ${where}`,
  ]);

  const items = rows.map((row) => ({
    id: row.id,
    user_id: row.user_id,
    balance: row.balance,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    currency: { code: row.currency_code, name: row.currency_name, symbol: row.currency_symbol },
    player: row.external_user_id
      ? { display_name: row.display_name, external_user_id: row.external_user_id, app_id: row.app_id, app_name: row.app_name, wallet_mode: row.wallet_mode }
      : null,
  }));
  return { items, total: Number(counted[0]?.total ?? 0), ...pagination };
};

const adminAdjustWallet = async (payload: AdminAdjustWalletBody, context: AdminAuditContext = {}) => {
  const unsigned_amount = BigInt(payload.amount.startsWith('-') ? payload.amount.slice(1) : payload.amount);
  const amount = payload.direction === 'debit' || (!payload.direction && payload.amount.startsWith('-')) ? -unsigned_amount : unsigned_amount;
  if (amount === 0n) throw new AppError(httpStatus.BAD_REQUEST, 'amount cannot be zero');

  // Seamless players: their real coins live in the host app's wallet and the
  // local wallet is a mirror, so the host must change too. A debit is taken
  // from the host first (it may refuse: insufficient balance); a credit is
  // journaled in the same transaction and delivered until the host accepts.
  const adjustment_id = randomUUID();
  const host_key = seamlessKeys.adminAdjustment(adjustment_id);
  const player = await getUserWalletContext(payload.user_id);
  const host = player.isSeamless && player.platformApp && player.externalUserId
    ? { app: player.platformApp, external_user_id: player.externalUserId }
    : null;
  let host_debit: { balanceAfter?: bigint; txId?: string } | null = null;
  if (host && amount < 0n && (await appliesWithoutApproval(payload, context, unsigned_amount))) {
    host_debit = await debitHostForAdjustment(host, { key: host_key, adjustment_id, user_id: payload.user_id, amount: unsigned_amount, reason: payload.reason });
  }

  const result = await prisma.$transaction(async (tx) => {
    const currency = await getCurrency(tx);
    const wallet = await tx.wallet.findUnique({ where: { user_id_currency_id: { user_id: payload.user_id, currency_id: currency.id } }, include: { currency: true } });
    if (!wallet) throw new AppError(httpStatus.NOT_FOUND, 'Player wallet not found for user ID');
    const policy = await tx.adminPolicy.findUnique({ where: { code: 'default' } });
    const threshold = policy?.wallet_adjustment_threshold ?? 10000n;
    if (!payload.approval_id && !isApprovalExempt(context.actor_role) && (amount < 0n ? -amount : amount) >= threshold) {
      if (!context.admin_user_id || !context.idempotency_key) throw new AppError(httpStatus.UNAUTHORIZED, 'Authenticated admin and Idempotency-Key are required');
      const approval = await createPendingApproval({ admin_user_id: context.admin_user_id, action_type: 'wallet.adjust', target_type: 'wallet', target_id: wallet.id, payload: { user_id: payload.user_id, direction: amount > 0n ? 'credit' : 'debit', amount: unsigned_amount.toString(), reason: payload.reason, ticket_reference: payload.ticket_reference ?? null }, idempotency_key: context.idempotency_key }, tx);
      await tx.auditLog.create({ data: { actor_type: AuditActorType.admin, actor_id: context.admin_user_id, admin_user_id: context.admin_user_id, actor_role: context.actor_role, outcome: 'success', action: 'wallet.adjustment.submitted_for_approval', entity_type: 'wallet', entity_id: wallet.id, approval_request_id: approval.id, request_id: context.request_id, ip_address: context.ip_address, user_agent: context.user_agent, new_values: { user_id: payload.user_id, amount: payload.amount, reason: payload.reason } } });
      return { status: 'pending_approval' as const, approval_id: approval.id, expires_at: approval.expires_at };
    }
    if (payload.approval_id) {
      const approval = await tx.adminApprovalRequest.findUnique({ where: { id: payload.approval_id } });
      if (!approval || approval.action_type !== 'wallet.adjust' || approval.status !== AdminApprovalStatus.approved || approval.expires_at <= new Date()) throw new AppError(httpStatus.CONFLICT, 'Wallet adjustment approval is not ready');
      if (approval.requested_by_admin_id !== context.admin_user_id) throw new AppError(httpStatus.FORBIDDEN, 'Only the requesting admin can apply this approval');
      verifyApprovalPayloadHash(approval.payload, approval.payload_hash);
      const approved = approval.payload as { user_id?: string; direction?: string; amount?: string; reason?: string; ticket_reference?: string | null };
      if (approved.user_id !== payload.user_id || approved.direction !== (amount > 0n ? 'credit' : 'debit') || approved.amount !== unsigned_amount.toString() || approved.reason !== payload.reason || (approved.ticket_reference ?? null) !== (payload.ticket_reference ?? null)) throw new AppError(httpStatus.CONFLICT, 'Wallet adjustment does not match the approved request');
    }
    if (host && amount < 0n && !host_debit) {
      // The approval policy changed between the check above and now; nothing was taken from the host.
      throw new AppError(httpStatus.CONFLICT, 'Wallet balance changed; retry the adjustment');
    }
    // After a host debit the host's figure is the truth; otherwise move the mirror by the amount.
    const balance_after = host_debit
      ? (host_debit.balanceAfter ?? (wallet.balance + amount < 0n ? 0n : wallet.balance + amount))
      : wallet.balance + amount;
    if (balance_after < 0n) {
      throw new AppError(httpStatus.BAD_REQUEST, 'Wallet balance cannot become negative');
    }

    const updated = await tx.wallet.update({
      where: { id: wallet.id },
      data: {
        balance: balance_after,
        version: { increment: 1 },
      },
    });

    const ledger = await tx.walletLedger.create({
      data: {
        id: adjustment_id,
        wallet_id: wallet.id,
        user_id: payload.user_id,
        type: amount > 0n ? WalletLedgerType.admin_credit : WalletLedgerType.admin_debit,
        amount,
        balance_before: wallet.balance,
        balance_after,
        reference_type: 'admin_adjustment',
        metadata: {
          reason: payload.reason,
          direction: amount > 0n ? 'credit' : 'debit',
          ticket_reference: payload.ticket_reference ?? null,
          ...(host ? { host_app_id: host.app.id, host_key, host_tx_id: host_debit?.txId ?? null } : {}),
        },
      },
    });

    await tx.auditLog.create({
      data: {
        actor_type: AuditActorType.admin,
        actor_id: context.admin_user_id,
        admin_user_id: context.admin_user_id,
        actor_role: context.actor_role,
        request_id: context.request_id,
        ip_address: context.ip_address,
        user_agent: context.user_agent,
        approval_request_id: payload.approval_id,
        outcome: 'success',
        action: 'wallet.admin_adjusted',
        entity_type: 'wallet',
        entity_id: wallet.id,
        new_values: {
          user_id: payload.user_id,
          amount: amount.toString(),
          reason: payload.reason,
          direction: amount > 0n ? 'credit' : 'debit',
          ticket_reference: payload.ticket_reference ?? null,
          ledger_id: ledger.id,
        },
      },
    });

    await tx.outboxEvent.create({
      data: {
        aggregate_type: 'wallet',
        aggregate_id: wallet.id,
        event_type: 'wallet.balance.updated',
        socket_room: `user:${payload.user_id}`,
        payload: {
          wallet_id: wallet.id,
          balance: balance_after.toString(),
          wallet_version: updated.version,
          reason: 'admin_adjustment',
        } satisfies WalletBalanceUpdatedPayload,
      },
    });

    if (host && amount > 0n) {
      await enqueueSeamlessCredit(
        tx,
        { platform_app_id: host.app.id, external_user_id: host.external_user_id },
        { idempotency_key: host_key, type: 'admin_adjustment', user_id: payload.user_id, amount, game_code: ADMIN_ADJUSTMENT_GAME_CODE, round_id: null, reference_id: adjustment_id },
      );
    }

    if (payload.approval_id) await markApprovalApplied(tx, payload.approval_id, context);
    return { status: 'applied' as const, wallet: updated, ledger };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  // If this transaction failed after a host debit, the reconciler finds the
  // debit without its ledger row and gives the coins back to the host.

  if (result.status !== 'applied' || !host) return { ...result, host_sync: 'not_needed' as const };
  if (amount < 0n) {
    await markSeamlessDebitCompleted(host_key);
    return { ...result, host_sync: 'confirmed' as const, host_app_name: host.app.app_name };
  }
  await dispatchSeamlessCreditNow(host_key);
  const transfer = await prisma.seamlessWalletTransfer.findUnique({ where: { idempotency_key: host_key }, select: { status: true } });
  return {
    ...result,
    host_sync: transfer?.status === 'completed' ? ('confirmed' as const) : ('pending' as const),
    host_app_name: host.app.app_name,
  };
};

/** Same rule the transaction applies: will this adjustment run now rather than wait for approval? */
const appliesWithoutApproval = async (payload: AdminAdjustWalletBody, context: AdminAuditContext, unsigned_amount: bigint) => {
  if (payload.approval_id || isApprovalExempt(context.actor_role)) return true;
  const policy = await prisma.adminPolicy.findUnique({ where: { code: 'default' }, select: { wallet_adjustment_threshold: true } });
  return unsigned_amount < (policy?.wallet_adjustment_threshold ?? 10000n);
};

/**
 * Takes an admin debit from the host wallet before the local transaction.
 * Journaled first, so a debit the host took but we never recorded is found
 * by the reconciler and given back.
 */
export const debitHostForAdjustment = async (
  host: { app: SeamlessAppConfig; external_user_id: string },
  params: { key: string; adjustment_id: string; user_id: string; amount: bigint; reason: string },
) => {
  await journalSeamlessDebit({
    idempotency_key: params.key,
    platform_app_id: host.app.id,
    user_id: params.user_id,
    external_user_id: host.external_user_id,
    amount: params.amount,
    game_code: ADMIN_ADJUSTMENT_GAME_CODE,
    round_id: null,
    bet_id: params.adjustment_id,
    type: 'admin_adjustment',
  });
  try {
    const result = await SeamlessWalletClient.debitRemoteBet(host.app, {
      externalUserId: host.external_user_id,
      amount: params.amount,
      idempotencyKey: params.key,
      gameCode: ADMIN_ADJUSTMENT_GAME_CODE,
      type: 'admin_adjustment',
      reason: params.reason,
    });
    await markSeamlessDebitHostConfirmed(params.key, result);
    return result;
  } catch (error) {
    // 400/403 are definitive refusals (insufficient balance, wallet locked):
    // nothing was taken. Anything else stays pending for the reconciler.
    if (error instanceof AppError && (error.statusCode === httpStatus.BAD_REQUEST || error.statusCode === httpStatus.FORBIDDEN)) {
      await markSeamlessDebitRejected(params.key, error.message);
    }
    throw error;
  }
};

export const creditPlatformPurchase = async (
  tx: Prisma.TransactionClient,
  params: {
    user_id: string;
    amount: bigint;
    reference_type: string;
    reference_id: string;
    metadata?: Prisma.InputJsonValue;
  },
) => {
  const wallet = await ensureWallet(params.user_id, tx);
  const balance_after = wallet.balance + params.amount;
  const updated = await tx.wallet.update({
    where: { id: wallet.id },
    data: {
      balance: balance_after,
      version: { increment: 1 },
    },
  });
  const ledger = await tx.walletLedger.create({
    data: {
      wallet_id: wallet.id,
      user_id: params.user_id,
      type: WalletLedgerType.purchase_credit,
      amount: params.amount,
      balance_before: wallet.balance,
      balance_after,
      reference_type: params.reference_type,
      reference_id: params.reference_id,
      metadata: params.metadata,
    },
  });
  await tx.outboxEvent.create({
    data: {
      aggregate_type: 'wallet',
      aggregate_id: wallet.id,
      event_type: 'wallet.balance.updated',
      socket_room: `user:${params.user_id}`,
      payload: {
        wallet_id: wallet.id,
        balance: balance_after.toString(),
        wallet_version: updated.version,
        reason: 'purchase_credit',
      } satisfies WalletBalanceUpdatedPayload,
    },
  });
  return { wallet: updated, ledger, balance_after };
};

export const debitPlatformWithdrawal = async (
  tx: Prisma.TransactionClient,
  params: {
    user_id: string;
    amount: bigint;
    reference_type: string;
    reference_id: string;
    metadata?: Prisma.InputJsonValue;
  },
) => {
  const wallet = await ensureWallet(params.user_id, tx);
  if (wallet.balance < params.amount) {
    throw new AppError(httpStatus.BAD_REQUEST, 'Insufficient wallet balance');
  }

  const balance_after = wallet.balance - params.amount;
  const updated = await tx.wallet.update({
    where: { id: wallet.id },
    data: {
      balance: balance_after,
      version: { increment: 1 },
    },
  });
  const ledger = await tx.walletLedger.create({
    data: {
      wallet_id: wallet.id,
      user_id: params.user_id,
      type: WalletLedgerType.withdrawal_debit,
      amount: -params.amount,
      balance_before: wallet.balance,
      balance_after,
      reference_type: params.reference_type,
      reference_id: params.reference_id,
      metadata: params.metadata,
    },
  });
  await tx.outboxEvent.create({
    data: {
      aggregate_type: 'wallet',
      aggregate_id: wallet.id,
      event_type: 'wallet.balance.updated',
      socket_room: `user:${params.user_id}`,
      payload: {
        wallet_id: wallet.id,
        balance: balance_after.toString(),
        wallet_version: updated.version,
        reason: 'withdrawal_debit',
      } satisfies WalletBalanceUpdatedPayload,
    },
  });
  return { wallet: updated, ledger, balance_after, balance_before: wallet.balance };
};

const WalletService = {
  getMyWallet,
  getTransactions,
  listAdminWallets,
  adminAdjustWallet,
};

export default WalletService;
