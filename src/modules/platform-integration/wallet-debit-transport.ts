import { connect as connectH2, sensitiveHeaders, type ClientHttp2Session } from 'node:http2';
import { isIP } from 'node:net';
import { connect as connectTLS, type TLSSocket } from 'node:tls';
import { recordRouteTiming } from '@/utils/player-latency';

const IDLE_MS = 45_000;
const CONNECT_MS = 4_000;
const RETRY_WARM_MS = 60_000;
const ORIGIN_LIMIT = 16;
const STREAM_LIMIT = 32;

type Entry = {
  socket: TLSSocket;
  session?: ClientHttp2Session;
  capacity: number;
  active: number;
  cooling?: boolean;
};

// A dedicated connection per HTTPS origin. Warming only negotiates TLS and
// HTTP/2. No request, player ID, token or balance is sent during warm-up.
export class DebitConnections {
  private entries = new Map<string, Entry>();
  private stopped = false;

  warm(url: URL) {
    if (this.stopped || url.protocol !== 'https:' || url.username || url.password ||
        isIP(url.hostname) || url.hostname.startsWith('[') || this.entries.has(url.origin) ||
        this.entries.size >= ORIGIN_LIMIT) return;

    const origin = url.origin;
    const started = performance.now();
    const socket = connectTLS({
      host: url.hostname, servername: url.hostname, port: Number(url.port || 443),
      ALPNProtocols: ['h2', 'http/1.1'], rejectUnauthorized: true,
    });
    const entry: Entry = { socket, capacity: 0, active: 0 };
    this.entries.set(origin, entry);
    const remove = () => {
      if (!entry.cooling && this.entries.get(origin) === entry) this.entries.delete(origin);
    };
    const timer = setTimeout(() => socket.destroy(), CONNECT_MS);
    timer.unref();
    socket.unref();
    socket.setNoDelay(true);
    socket.once('error', () => socket.destroy());
    socket.once('close', () => {
      clearTimeout(timer);
      if (entry.session || this.stopped) remove();
      // Avoid repeatedly negotiating H2 with an HTTP/1.1-only gateway.
      else setTimeout(remove, RETRY_WARM_MS).unref();
    });
    socket.once('secureConnect', () => {
      if (this.stopped || socket.alpnProtocol !== 'h2') {
        socket.destroy();
        return;
      }
      try {
        const session = connectH2(origin, { createConnection: () => socket });
        entry.session = session;
        session.on('error', () => session.destroy());
        session.once('close', remove);
        session.once('goaway', () => {
          remove();
          session.close();
        });
        session.on('remoteSettings', (settings) => {
          clearTimeout(timer);
          entry.capacity = Math.min(STREAM_LIMIT, settings.maxConcurrentStreams ?? STREAM_LIMIT);
        });
        session.once('remoteSettings', () =>
          recordRouteTiming('host/connection:h2', performance.now() - started));
        session.setTimeout(IDLE_MS, () => session.close());
      } catch {
        socket.destroy();
      }
    });
  }

  // Only a ready session is eligible. Cold starts, non-H2 servers, and
  // saturated sessions use the original fetch path without waiting in line.
  tryDebit(url: URL, headers: Record<string, string>, body: string, timeoutMs: number): Promise<Response> | undefined {
    if (this.stopped || url.username || url.password) return;
    const entry = this.entries.get(url.origin);
    const session = entry?.session;
    if (!entry || !session || entry.cooling || session.destroyed || session.closed || entry.active >= entry.capacity) return;

    // Once request() is attempted there is no transport retry. The caller
    // checks the original transaction key on any ambiguous failure.
    const started = performance.now();
    entry.active++;
    return new Promise<Response>((resolve, reject) => {
      const stream = session.request({
        ':method': 'POST',
        ':path': url.pathname + url.search,
        ...headers,
        'content-length': String(Buffer.byteLength(body)),
        'accept-encoding': 'identity',
        [sensitiveHeaders]: ['x-signature', 'x-nonce', 'x-operator-id', 'x-timestamp'],
      });
      const timer = setTimeout(() => {
        reject(new Error('Wallet debit timed out'));
        stream.destroy();
      }, timeoutMs);
      timer.unref();
      let status = 0;
      let ended = false;
      const chunks: Buffer[] = [];
      stream.once('response', (head) => {
        status = Number(head[':status']);
        recordRouteTiming('host/headers:h2', performance.now() - started);
      });
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.once('error', reject);
      stream.once('aborted', () => reject(new Error('Wallet debit stream aborted')));
      stream.once('close', () => {
        clearTimeout(timer);
        if (!ended) reject(new Error('Wallet debit stream closed'));
      });
      stream.once('end', () => {
        ended = true;
        clearTimeout(timer);
        if (!status || stream.rstCode) {
          reject(new Error('Incomplete wallet debit response'));
          return;
        }
        try {
          const empty = [204, 205, 304].includes(status);
          resolve(new Response(empty ? null : Buffer.concat(chunks), { status }));
        } catch (error) {
          reject(error);
        }
      });
      stream.end(body);
    }).catch((error) => {
      // Drain other streams. Only future requests may use the fallback.
      if (!entry.cooling && this.entries.get(url.origin) === entry) {
        entry.cooling = true;
        session.close();
        setTimeout(() => {
          if (this.entries.get(url.origin) === entry) this.entries.delete(url.origin);
        }, RETRY_WARM_MS).unref();
      }
      throw error;
    }).finally(() => { entry.active--; });
  }

  close() {
    this.stopped = true;
    for (const entry of this.entries.values()) {
      if (entry.session) entry.session.close();
      else entry.socket.destroy();
    }
    this.entries.clear();
  }
}

// Only the serving API enables warm sessions. Workers continue to use their
// separate existing credit, refund, balance and reconciliation transports.
let connections: DebitConnections | undefined;

export function startDebitConnections() {
  connections = new DebitConnections();
  return () => {
    connections?.close();
    connections = undefined;
  };
}

export function warmDebitConnection(url: string) {
  try {
    connections?.warm(new URL(url));
  } catch {
    // Optional preconnect must never be required for a wallet operation.
  }
}

export function tryWarmDebit(url: string, headers: Record<string, string>, body: string, timeoutMs: number) {
  return connections?.tryDebit(new URL(url), headers, body, timeoutMs);
}
