import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ tls: vi.fn(), http2: vi.fn() }));
vi.mock('node:tls', () => ({ connect: mocks.tls }));
vi.mock('node:http2', () => ({ connect: mocks.http2, sensitiveHeaders: Symbol('sensitive') }));
vi.mock('@/utils/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import {
  DebitConnections, startDebitConnections, warmDebitConnection,
} from '@/modules/platform-integration/wallet-debit-transport';
import { SeamlessWalletClient } from '@/modules/platform-integration/seamless-wallet.client';

const url = new URL('https://wallet.test:8555/api/v1/internal/wallet/debit');
const app = {
  id: 'fixture', app_name: 'fixture', package_name: 'test', wallet_mode: 'seamless',
  wallet_base_url: url.origin + '/api/v1', signing_secret: 'test-only',
};
const bet = { externalUserId: 'p1', amount: 10n, idempotencyKey: 'game-bet:1' };

class Stream extends EventEmitter {
  end = vi.fn();
  destroy = vi.fn(() => this.emit('close'));
  reply(status: number, json: object) {
    this.emit('response', { ':status': status });
    this.emit('data', Buffer.from(JSON.stringify(json)));
    this.emit('end');
    this.emit('close');
  }
}

function gateway(protocol = 'h2') {
  const socket = Object.assign(new EventEmitter(), {
    alpnProtocol: protocol, unref: vi.fn(), setNoDelay: vi.fn(),
    destroy: vi.fn(() => { socket.emit('close'); }),
  });
  const session = Object.assign(new EventEmitter(), {
    request: vi.fn((_headers: Record<string, unknown>) => new Stream()),
    close: vi.fn(() => { session.emit('close'); }),
    setTimeout: vi.fn(),
  });
  mocks.tls.mockReturnValue(socket);
  mocks.http2.mockReturnValue(session);
  return {
    socket, session,
    ready(maxConcurrentStreams = 32) {
      socket.emit('secureConnect');
      session.emit('remoteSettings', { maxConcurrentStreams });
    },
    stream(i = 0) { return session.request.mock.results[i]!.value as Stream; },
  };
}

describe('wallet debit connections', () => {
  let pool: DebitConnections;
  let stop: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    pool = new DebitConnections();
  });
  afterEach(() => {
    stop?.();
    stop = undefined;
    pool.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('preconnects once without requests, waits for settings, and isolates origins', () => {
    const { socket, session } = gateway();
    pool.warm(new URL('http://wallet.test'));
    pool.warm(new URL('https://user@wallet.test'));
    pool.warm(url);
    pool.warm(url);
    expect(mocks.tls).toHaveBeenCalledTimes(1);
    expect(mocks.tls).toHaveBeenCalledWith(expect.objectContaining({
      servername: 'wallet.test', port: 8555, rejectUnauthorized: true,
    }));
    socket.emit('secureConnect');
    expect(pool.tryDebit(url, {}, '', 100)).toBeUndefined();
    session.emit('remoteSettings', { maxConcurrentStreams: 1 });
    expect(pool.tryDebit(new URL('https://wallet.test'), {}, '', 100)).toBeUndefined();
    expect(session.request).not.toHaveBeenCalled();
    session.emit('goaway');
    expect(pool.tryDebit(url, {}, '', 100)).toBeUndefined();
  });

  it('preserves bytes and status while multiplexing within the gateway limit', async () => {
    const g = gateway();
    pool.warm(url);
    g.ready(2);
    const body = '{"player":"খ"}';
    const first = pool.tryDebit(url, { 'X-Signature': 'fixture' }, body, 6000)!;
    const second = pool.tryDebit(url, {}, '{}', 6000)!;
    expect(pool.tryDebit(url, {}, '{}', 6000)).toBeUndefined();
    expect(g.session.request).toHaveBeenCalledWith(expect.objectContaining({
      ':method': 'POST', ':path': url.pathname, 'X-Signature': 'fixture',
      'content-length': String(Buffer.byteLength(body)),
    }));
    expect(g.stream().end).toHaveBeenCalledWith(body);
    g.stream(1).reply(423, { locked: true });
    g.stream().reply(200, { balance: 95 });
    expect((await second).status).toBe(423);
    expect(await (await first).json()).toEqual({ balance: 95 });
    const third = pool.tryDebit(url, {}, '{}', 6000)!;
    g.stream(2).reply(200, {});
    expect((await third).ok).toBe(true);
  });

  it('keeps the existing fetch path for a gateway without h2', async () => {
    const g = gateway('http/1.1');
    const fetcher = vi.fn(async () => Response.json({ balance: 40 }));
    vi.stubGlobal('fetch', fetcher);
    stop = startDebitConnections();
    warmDebitConnection(url.href);
    g.ready();
    expect(await SeamlessWalletClient.debitRemoteBet(app, bet)).toMatchObject({ balanceAfter: 40n });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(mocks.tls).toHaveBeenCalledTimes(1);
    expect(mocks.http2).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'aborted', 'close', 'error'])('checks the same key after %s without another POST', async (failure) => {
    const g = gateway();
    const fetcher = vi.fn(async () => Response.json({ found: true, amount: 10 }));
    vi.stubGlobal('fetch', fetcher);
    stop = startDebitConnections();
    warmDebitConnection(url.href);
    g.ready();
    const response = SeamlessWalletClient.debitRemoteBet(app, bet);
    if (failure === 'timeout') await vi.advanceTimersByTimeAsync(6000);
    else g.stream().emit(failure, new Error('disconnected'));
    expect(await response).toEqual({});
    expect(g.session.request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(g.stream().end.mock.calls[0]![0]).idempotencyKey).toBe(bet.idempotencyKey);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(
      url.origin + '/api/v1/internal/wallet/transaction/game-bet%3A1',
      expect.objectContaining({ method: 'GET' }),
    );
    warmDebitConnection(url.href);
    expect(mocks.tls).toHaveBeenCalledTimes(1);
  });

  it('does not move admin adjustments onto the game connection', async () => {
    const g = gateway();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ balance: 99 })));
    stop = startDebitConnections();
    warmDebitConnection(url.href);
    g.ready();
    await SeamlessWalletClient.debitRemoteBet(app, { ...bet, type: 'admin_adjustment' });
    expect(g.session.request).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
