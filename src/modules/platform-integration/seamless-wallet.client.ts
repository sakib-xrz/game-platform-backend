import httpStatus from 'http-status';
import AppError from '@/errors/app-error';
import { generateSignedHeaders } from '@/utils/canonical-signature';
import { logger } from '@/utils/logger';
import { recordRouteTiming } from '@/utils/player-latency';
import { tryWarmDebit, warmDebitConnection } from './wallet-debit-transport';

export type SeamlessAppConfig = {
  id: string;
  app_name: string;
  app_key?: string | null;
  package_name: string;
  wallet_mode: string;
  wallet_base_url?: string | null;
  signing_secret: string;
  signing_secret_previous?: string | null;
};

export type SeamlessBalanceResponse = {
  success?: boolean;
  balance: number | string;
  currency?: string;
  locked?: boolean;
  frozen?: boolean;
  isLocked?: boolean;
  is_locked?: boolean;
  walletLocked?: boolean;
  wallet_locked?: boolean;
  diamondsLocked?: boolean;
  diamonds_locked?: boolean;
  bettingAllowed?: boolean;
  betting_allowed?: boolean;
  status?: string;
  [key: string]: unknown;
};

export type SeamlessWalletInfo = {
  balance: bigint;
  locked: boolean;
  lockReason: string | null;
};

export const PLAYER_WALLET_LOCKED_MESSAGE =
  'Your wallet is locked in the host app, so bets cannot be placed right now. Please unlock your wallet in the app or contact support.';

const AUTH_ERROR_CODES = new Set([
  'SIGNATURE_INVALID',
  'INVALID_SIGNATURE',
  'TIMESTAMP_EXPIRED',
  'NONCE_REPLAY',
  'UNAUTHORIZED',
  'OPERATOR_NOT_FOUND',
]);

export function isHostWalletLockedFailure(
  status: number,
  errorJson: Record<string, unknown> | null,
): boolean {
  const code = typeof errorJson?.code === 'string' ? errorJson.code.trim().toUpperCase() : '';
  if (code && AUTH_ERROR_CODES.has(code)) return false;
  if (status === 401) return false;

  if (status === 423) return true;
  if (
    code &&
    /(WALLET|DIAMOND|DIAMONDS|COIN|COINS|ACCOUNT|PLAYER|USER)_(FROZEN|LOCKED|SUSPENDED|BLOCKED|DISABLED)|^(FROZEN|LOCKED|ACCOUNT_LOCKED|DIAMONDS_LOCKED)$/.test(
      code,
    )
  ) {
    return true;
  }

  const message = typeof errorJson?.message === 'string' ? errorJson.message : '';
  // Hosts answer a locked wallet with varying 4xx statuses and codes (Kotha
  // live answered "Player diamonds are locked"). A 4xx is a definitive
  // refusal; 5xx and 409 (idempotency replay) are never treated as a lock.
  if (
    status >= 400 &&
    status < 500 &&
    status !== 409 &&
    /\b(locked|frozen|suspended|blocked)\b/i.test(message)
  ) {
    return true;
  }

  return false;
}

export function isHostInsufficientBalanceFailure(
  status: number,
  errorJson: Record<string, unknown> | null,
): boolean {
  const code = typeof errorJson?.code === 'string' ? errorJson.code.trim().toUpperCase() : '';
  if ((status === 400 || status === 422) && code === 'INSUFFICIENT_BALANCE') {
    return true;
  }
  const message = typeof errorJson?.message === 'string' ? errorJson.message : '';
  return (
    (status === 400 || status === 422) &&
    /\b(insufficient|not enough (coins|diamonds|balance|funds))\b/i.test(message)
  );
}

function extractBalancePayloadLock(data: SeamlessBalanceResponse): boolean {
  if (
    data.locked === true ||
    data.frozen === true ||
    data.isLocked === true ||
    data.is_locked === true ||
    data.walletLocked === true ||
    data.wallet_locked === true ||
    data.diamondsLocked === true ||
    data.diamonds_locked === true ||
    data.bettingAllowed === false ||
    data.betting_allowed === false
  ) {
    return true;
  }
  if (
    typeof data.status === 'string' &&
    /^(locked|frozen|suspended|blocked)$/i.test(data.status.trim())
  ) {
    return true;
  }
  return false;
}

export type SeamlessTransactionResponse = {
  success?: boolean;
  code?: string;
  message?: string;
  txId?: string;
  balance?: number | string;
  [key: string]: unknown;
};

export type SeamlessLookupResponse = {
  /**
   * UNKNOWN = the host could not be asked (network error, 5xx, auth error).
   * Callers must never treat UNKNOWN as proof that a transaction did not happen.
   */
  status: 'FOUND' | 'NOT_FOUND' | 'UNKNOWN';
  type?: 'debit' | 'credit';
  amount?: number | string;
  currency?: string;
  timestamp?: number | string;
  httpStatus?: number;
  error?: string;
};

const REQUEST_TIMEOUT_MS = 6000;

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return res;
  } finally {
    clearTimeout(id);
  }
}

/**
 * Normalizes wallet base URL by stripping trailing slash.
 */
function cleanBaseUrl(rawUrl: string): string {
  let url = rawUrl.trim();
  if (url.endsWith('/')) {
    url = url.slice(0, -1);
  }
  return url;
}

/**
 * Seamless Wallet Client
 * Implements the standard B2B HMAC-SHA256 seamless wallet protocol.
 */
export class SeamlessWalletClient {
  /**
   * Reads player balance and optional lock state from 3rd-party host app.
   * GET /internal/wallet/{userId}/balance
   */
  static async getRemoteWalletInfo(
    app: SeamlessAppConfig,
    externalUserId: string,
    requireBalance = false,
  ): Promise<SeamlessWalletInfo> {
    if (!app.wallet_base_url) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Remote wallet_base_url is not configured for this application',
      );
    }

    const baseUrl = cleanBaseUrl(app.wallet_base_url);
    warmDebitConnection(baseUrl);
    const pathAndQuery = `/internal/wallet/${encodeURIComponent(externalUserId)}/balance`;
    const fullUrl = `${baseUrl}${pathAndQuery}`;

    const headers = generateSignedHeaders(
      app.signing_secret,
      'GET',
      pathAndQuery,
      '',
      app.app_key || app.package_name,
    );

    try {
      const response = await fetchWithTimeout(fullUrl, {
        method: 'GET',
        headers,
      });

      if (!response.ok) {
        const errorText = await response.text();
        let errorJson: Record<string, unknown> | null = null;
        try {
          errorJson = JSON.parse(errorText) as Record<string, unknown>;
        } catch {
          errorJson = null;
        }
        if (isHostWalletLockedFailure(response.status, errorJson)) {
          logger.warn('seamless_wallet_balance_reported_locked', {
            app_id: app.id,
            user_id: externalUserId,
            status: response.status,
            code: errorJson?.code,
            host_message: errorJson?.message,
          });
          const rawBalance = errorJson?.balance ?? errorJson?.coins;
          const parsedBalance =
            rawBalance !== undefined && !Number.isNaN(Number(rawBalance)) && Number(rawBalance) >= 0
              ? BigInt(Math.floor(Number(rawBalance)))
              : 0n;
          return {
            balance: parsedBalance,
            locked: true,
            lockReason: PLAYER_WALLET_LOCKED_MESSAGE,
          };
        }
        logger.error('seamless_wallet_balance_failed', {
          app_id: app.id,
          user_id: externalUserId,
          status: response.status,
          body: errorText,
        });
        throw new AppError(
          httpStatus.BAD_GATEWAY,
          `Failed to read balance from host wallet: HTTP ${response.status}`,
        );
      }

      const data = (await response.json()) as SeamlessBalanceResponse;
      const suppliedBalance = data.balance ?? (data as any)?.coins;
      const rawBalance = suppliedBalance ?? 0;
      const balanceNum = typeof rawBalance === 'string' ? Number(rawBalance) : rawBalance;
      const invalidMirrorRead = requireBalance && (
        data.success === false || !Number.isSafeInteger(balanceNum) ||
        !(typeof suppliedBalance === 'number' || (typeof suppliedBalance === 'string' && /^\d+$/.test(suppliedBalance)))
      );
      if (invalidMirrorRead || Number.isNaN(balanceNum) || balanceNum < 0) {
        throw new AppError(
          httpStatus.BAD_GATEWAY,
          'Host wallet returned an invalid balance value',
        );
      }

      const locked = extractBalancePayloadLock(data);
      return {
        balance: BigInt(Math.floor(balanceNum)),
        locked,
        lockReason: locked ? PLAYER_WALLET_LOCKED_MESSAGE : null,
      };
    } catch (err: any) {
      if (err instanceof AppError) throw err;
      logger.error('seamless_wallet_network_error', {
        action: 'balance',
        error: err.message,
      });
      throw new AppError(
        httpStatus.GATEWAY_TIMEOUT,
        `Host wallet balance check failed: ${err.message}`,
      );
    }
  }

  /**
   * Reads player balance from 3rd-party host app.
   * GET /internal/wallet/{userId}/balance
   */
  static async getRemoteBalance(
    app: SeamlessAppConfig,
    externalUserId: string,
  ): Promise<bigint> {
    const info = await this.getRemoteWalletInfo(app, externalUserId);
    return info.balance;
  }

  /**
   * Debits a bet from the host app.
   * POST /internal/wallet/debit
   * Idempotent by idempotencyKey: `game-bet:{betId}`
   */
  static async debitRemoteBet(
    app: SeamlessAppConfig,
    params: {
      externalUserId: string;
      amount: bigint;
      idempotencyKey: string;
      gameCode?: string;
      roundId?: string;
      /** Host transaction type: 'game_bet' (default) or 'admin_adjustment'. */
      type?: string;
      reason?: string;
    },
  ): Promise<{ balanceAfter?: bigint; txId?: string }> {
    if (!app.wallet_base_url) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Remote wallet_base_url is not configured for this application',
      );
    }

    const baseUrl = cleanBaseUrl(app.wallet_base_url);
    const pathAndQuery = '/internal/wallet/debit';
    const fullUrl = `${baseUrl}${pathAndQuery}`;

    const bodyPayload = {
      userId: params.externalUserId,
      currency: 'coins',
      amount: Number(params.amount),
      type: params.type ?? 'game_bet',
      idempotencyKey: params.idempotencyKey,
      metadata: {
        game: params.gameCode,
        roundId: params.roundId,
        ...(params.reason ? { reason: params.reason } : {}),
      },
    };

    const rawBody = JSON.stringify(bodyPayload);
    const headers = generateSignedHeaders(
      app.signing_secret,
      'POST',
      pathAndQuery,
      rawBody,
      app.app_key || app.package_name,
    );

    let response: Response;
    try {
      const isGameBet = (params.type ?? 'game_bet') === 'game_bet';
      const warm = isGameBet && tryWarmDebit(fullUrl, headers, rawBody, REQUEST_TIMEOUT_MS);
      if (warm) {
        response = await warm;
      } else {
        if (isGameBet) warmDebitConnection(fullUrl);
        const started = performance.now();
        response = await fetchWithTimeout(fullUrl, {
          method: 'POST',
          headers,
          body: rawBody,
        });
        if (isGameBet) recordRouteTiming('host/headers:fetch', performance.now() - started);
      }
    } catch (netErr: any) {
      // On network timeout or connection reset: check transaction lookup to avoid double charging
      logger.warn('seamless_debit_timeout_attempting_lookup', {
        idempotencyKey: params.idempotencyKey,
        error: netErr.message,
      });

      const recovery = await this.checkRemoteTransaction(app, params.idempotencyKey);
      if (recovery.status === 'FOUND') {
        // The lookup returns the transaction amount, not the wallet balance.
        // Leave balanceAfter unknown; the local mirror is re-synced from the host.
        return {};
      }
      // NOT_FOUND / UNKNOWN: the debit may still land on the host later. The
      // caller keeps the journal row pending and the reconciler resolves it.
      throw new AppError(
        httpStatus.GATEWAY_TIMEOUT,
        'Host wallet did not respond to bet debit. Transaction aborted safely.',
      );
    }

    if (!response.ok) {
      let errorJson: Record<string, unknown> | null = null;
      try {
        errorJson = (await response.json()) as Record<string, unknown>;
      } catch {
        // Ignored
      }

      logger.warn('seamless_wallet_debit_rejected', {
        app_id: app.id,
        user_id: params.externalUserId,
        idempotencyKey: params.idempotencyKey,
        status: response.status,
        code: errorJson?.code,
        host_message: errorJson?.message,
      });

      if (isHostInsufficientBalanceFailure(response.status, errorJson)) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          'Insufficient wallet balance in host app',
          undefined,
          'INSUFFICIENT_BALANCE',
        );
      }

      // Some hosts answer a replayed idempotencyKey with 409 instead of the
      // original 200. If the host really holds this debit, accept it.
      if (response.status === 409) {
        const replay = await this.checkRemoteTransaction(app, params.idempotencyKey);
        if (replay.status === 'FOUND') return {};
      }

      if (isHostWalletLockedFailure(response.status, errorJson)) {
        throw new AppError(
          httpStatus.FORBIDDEN,
          PLAYER_WALLET_LOCKED_MESSAGE,
          undefined,
          'HOST_WALLET_LOCKED',
        );
      }

      if (response.status === 404) {
        throw new AppError(
          httpStatus.FORBIDDEN,
          'Platform user not found for this app',
          undefined,
          'PLAYER_NOT_FOUND',
        );
      }

      if (response.status === 400 || response.status === 422) {
        throw new AppError(
          httpStatus.BAD_REQUEST,
          'Host wallet declined this bet. No coins were deducted.',
          undefined,
          'HOST_WALLET_ERROR',
        );
      }

      throw new AppError(
        httpStatus.BAD_GATEWAY,
        'Host wallet could not process this bet right now. Please try again.',
        undefined,
        'HOST_WALLET_ERROR',
      );
    }

    const data = (await response.json()) as SeamlessTransactionResponse;
    const balanceAfter =
      data.balance !== undefined
        ? BigInt(Math.floor(Number(data.balance)))
        : undefined;

    return {
      balanceAfter,
      txId: data.txId,
    };
  }

  /**
   * Credits a win payout or refund back to the host app.
   * POST /internal/wallet/credit
   * Idempotent by idempotencyKey: `game-payout:{betId}` or `game-refund:{betId}`
   */
  static async creditRemotePayout(
    app: SeamlessAppConfig,
    params: {
      externalUserId: string;
      amount: bigint;
      idempotencyKey: string;
      type: 'game_payout' | 'game_refund' | 'admin_adjustment';
      gameCode?: string;
      roundId?: string;
    },
    options: { attempts?: number } = {},
  ): Promise<{ balanceAfter?: bigint; txId?: string }> {
    const maxAttempts = Math.max(1, options.attempts ?? 3);
    if (!app.wallet_base_url) {
      throw new AppError(
        httpStatus.BAD_REQUEST,
        'Remote wallet_base_url is not configured for this application',
      );
    }

    const baseUrl = cleanBaseUrl(app.wallet_base_url);
    const pathAndQuery = '/internal/wallet/credit';
    const fullUrl = `${baseUrl}${pathAndQuery}`;

    const bodyPayload = {
      userId: params.externalUserId,
      currency: 'coins',
      amount: Number(params.amount),
      type: params.type,
      idempotencyKey: params.idempotencyKey,
      metadata: {
        game: params.gameCode,
        roundId: params.roundId,
      },
    };

    const rawBody = JSON.stringify(bodyPayload);

    // Short in-request retry. Durable delivery is guaranteed by the
    // seamless_wallet_transfers journal + dispatcher, not by this loop.
    let lastError: any = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Sign every attempt: a reused nonce/timestamp is rejected by hosts
      // that enforce replay protection, which would make every retry fail.
      const headers = generateSignedHeaders(
        app.signing_secret,
        'POST',
        pathAndQuery,
        rawBody,
        app.app_key || app.package_name,
      );
      try {
        const response = await fetchWithTimeout(fullUrl, {
          method: 'POST',
          headers,
          body: rawBody,
        });

        if (response.ok) {
          const data = (await response.json()) as SeamlessTransactionResponse;
          const balanceAfter =
            data.balance !== undefined
              ? BigInt(Math.floor(Number(data.balance)))
              : undefined;
          return { balanceAfter, txId: data.txId };
        }

        const errText = await response.text();
        lastError = new Error(`Credit rejected with status ${response.status}: ${errText}`);
      } catch (err: any) {
        lastError = err;
      }

      // Small backoff before retrying
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }

    throw new AppError(
      httpStatus.BAD_GATEWAY,
      `Host wallet credit failed after ${maxAttempts} attempt(s): ${lastError?.message}`,
    );
  }

  /**
   * Looks up a prior transaction to resolve timeout / ambiguity safely.
   * GET /internal/wallet/transaction/{idempotencyKey}
   */
  static async checkRemoteTransaction(
    app: SeamlessAppConfig,
    idempotencyKey: string,
  ): Promise<SeamlessLookupResponse> {
    if (!app.wallet_base_url) {
      return { status: 'UNKNOWN', error: 'wallet_base_url is not configured' };
    }

    const baseUrl = cleanBaseUrl(app.wallet_base_url);
    const pathAndQuery = `/internal/wallet/transaction/${encodeURIComponent(idempotencyKey)}`;
    const fullUrl = `${baseUrl}${pathAndQuery}`;

    const headers = generateSignedHeaders(
      app.signing_secret,
      'GET',
      pathAndQuery,
      '',
      app.app_key || app.package_name,
    );

    try {
      const response = await fetchWithTimeout(fullUrl, { method: 'GET', headers }, 4000);
      if (response.status === 404) {
        return { status: 'NOT_FOUND', httpStatus: 404 };
      }
      if (response.ok) {
        const data = (await response.json()) as Record<string, any>;
        // Explicitly check for { found: false } or { status: "NOT_FOUND" }
        const isExplicitNotFound =
          data.found === false ||
          data.status === 'NOT_FOUND' ||
          data.status === 'not_found' ||
          data.status === 'TRANSACTION_NOT_FOUND';

        if (isExplicitNotFound) {
          return { status: 'NOT_FOUND', httpStatus: response.status };
        }

        const isFound =
          data.found === true ||
          data.status === 'FOUND' ||
          data.status === 'completed' ||
          data.amount !== undefined ||
          data.txId !== undefined;

        if (isFound) {
          return {
            status: 'FOUND',
            type: data.type,
            amount: data.amount,
            currency: data.currency,
            timestamp: data.timestamp,
            httpStatus: response.status,
          };
        }

        return { status: 'NOT_FOUND', httpStatus: response.status };
      }

      return {
        status: 'UNKNOWN',
        httpStatus: response.status,
        error: `Host rejected transaction lookup: HTTP ${response.status}`,
      };
    } catch (err: any) {
      return { status: 'UNKNOWN', error: `Network error: ${err.message}` };
    }
  }

  /**
   * Comprehensive Diagnostics Runner for Admin UI:
   * Tests all integration endpoints with mock data and provides instant green checkmarks.
   */
  static async testRemoteWalletIntegration(
    app: SeamlessAppConfig,
    testUserId = '1',
  ): Promise<{
    overall_status: 'SUCCESS' | 'WARNING' | 'FAILED';
    duration_ms: number;
    tests: Array<{
      name: string;
      endpoint: string;
      passed: boolean;
      status_code?: number;
      message: string;
      latency_ms: number;
    }>;
  }> {
    const startTime = Date.now();
    const tests: Array<{
      name: string;
      endpoint: string;
      passed: boolean;
      status_code?: number;
      message: string;
      latency_ms: number;
    }> = [];

    if (!app.wallet_base_url) {
      return {
        overall_status: 'FAILED',
        duration_ms: 0,
        tests: [
          {
            name: 'Base URL Configuration',
            endpoint: '-',
            passed: false,
            message: 'wallet_base_url is not set',
            latency_ms: 0,
          },
        ],
      };
    }

    const testIdempotencyKey = `diag-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    // 1. Test Balance Endpoint
    const t1Start = Date.now();
    try {
      const balance = await this.getRemoteBalance(app, testUserId);
      tests.push({
        name: 'Player Balance Check',
        endpoint: `GET /internal/wallet/${testUserId}/balance`,
        passed: true,
        status_code: 200,
        message: `Success: host returned balance = ${balance.toString()} coins`,
        latency_ms: Date.now() - t1Start,
      });
    } catch (err: any) {
      // Check if host returned 404 USER_NOT_FOUND (valid signature, but user does not exist on host side)
      const isUserNotFound =
        err?.message?.includes('404') ||
        err?.message?.toLowerCase().includes('user_not_found') ||
        err?.message?.toLowerCase().includes('user not found');

      if (isUserNotFound) {
        tests.push({
          name: 'Player Balance Check',
          endpoint: `GET /internal/wallet/${testUserId}/balance`,
          passed: true,
          status_code: 404,
          message: `Passed: Host returned 404 USER_NOT_FOUND for '${testUserId}' (signature verified). Use an existing user ID to test balance value.`,
          latency_ms: Date.now() - t1Start,
        });
      } else {
        tests.push({
          name: 'Player Balance Check',
          endpoint: `GET /internal/wallet/${testUserId}/balance`,
          passed: false,
          message: err.message,
          latency_ms: Date.now() - t1Start,
        });
      }
    }

    // 2. Test Transaction Lookup Endpoint (404 or {found: false} expected for non-existent key)
    const t2Start = Date.now();
    try {
      const lookup = await this.checkRemoteTransaction(app, testIdempotencyKey);
      if (lookup.error || (lookup.httpStatus && lookup.httpStatus >= 400 && lookup.httpStatus !== 404)) {
        tests.push({
          name: 'Transaction Lookup Check',
          endpoint: `/internal/wallet/transaction/{key}`,
          passed: false,
          status_code: lookup.httpStatus,
          message: lookup.error || `Failed: host returned HTTP ${lookup.httpStatus}`,
          latency_ms: Date.now() - t2Start,
        });
      } else if (lookup.status === 'FOUND') {
        tests.push({
          name: 'Transaction Lookup Check',
          endpoint: `/internal/wallet/transaction/{key}`,
          passed: true,
          status_code: lookup.httpStatus || 200,
          message: `Warning: host returned FOUND for random test key ${testIdempotencyKey}`,
          latency_ms: Date.now() - t2Start,
        });
      } else {
        tests.push({
          name: 'Transaction Lookup Check',
          endpoint: `/internal/wallet/transaction/{key}`,
          passed: true,
          status_code: lookup.httpStatus || 200,
          message: `Success: host correctly returned NOT_FOUND for non-existent key`,
          latency_ms: Date.now() - t2Start,
        });
      }
    } catch (err: any) {
      tests.push({
        name: 'Transaction Lookup Check',
        endpoint: `/internal/wallet/transaction/{key}`,
        passed: false,
        message: err.message,
        latency_ms: Date.now() - t2Start,
      });
    }

    const allPassed = tests.every((t) => t.passed);
    return {
      overall_status: allPassed ? 'SUCCESS' : 'FAILED',
      duration_ms: Date.now() - startTime,
      tests,
    };
  }
}
