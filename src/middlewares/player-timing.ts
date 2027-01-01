import type { RequestHandler } from 'express';
import { ERROR_CODES } from '@/errors/error-codes';
import { redisClient } from '@/infrastructure/redis/redis.client';

// Fixed route labels only. Never persist a URL, player identifier, token,
// request body or balance. Sampling is bounded and outside the response path.
const games = /^\/api\/v1\/games\/(greedy|greedy-classic|teen-patti|lucky-77)\/(snapshot|bets|my-bets|leaderboard|rounds(?:\/[^/]+)?)\/?$/;
const account = /^\/api\/v1\/(wallets\/me(?:\/transactions)?|integrations\/(?:session\/verify|wallet\/sync|games|launch))\/?$/;
const samples = new Map<string, { count: number; recent: number[] }>();
const LIMIT = 1024;
const errorCodes: ReadonlySet<string> = new Set(ERROR_CODES);
export const timingKey = 'game-api:player-timing:v1';

export const playerTiming: RequestHandler = (req, res, next) => {
  const game = games.exec(req.path);
  const route = game
    ? game[1] + '/' + (game[2]!.startsWith('rounds/') ? 'round' : game[2])
    : account.exec(req.path)?.[1];
  if (route && (req.method === 'GET' || req.method === 'POST')) {
    const start = performance.now();
    res.locals.playerStarted = start;
    res.once('finish', () => {
      const code = res.statusCode === 429 ? 'RATE_LIMITED' : res.locals.playerErrorCode;
      const reason = res.statusCode >= 400 && errorCodes.has(code) ? ':' + code : '';
      const key = route + ':' + Math.floor(res.statusCode / 100) + 'xx' + reason;
      let bucket = samples.get(key);
      if (!bucket) samples.set(key, bucket = { count: 0, recent: [] });
      bucket.recent[bucket.count++ % LIMIT] = performance.now() - start;
    });
  }
  next();
};

export function collectTimings() {
  const result: Record<string, { count: number; p50: number; p95: number }> = {};
  for (const [label, { count, recent }] of samples) {
    recent.sort((a, b) => a - b);
    const percentile = (p: number) => Number(recent[Math.ceil(recent.length * p) - 1]!.toFixed(1));
    result[label] = { count, p50: percentile(0.5), p95: percentile(0.95) };
  }
  samples.clear();
  return result;
}

export function startPlayerTimings(): NodeJS.Timeout {
  const timer = setInterval(() => {
    const routes = collectTimings();
    if (!redisClient.isReady || !Object.keys(routes).length) return;
    const summary = { version: 2, at: new Date().toISOString(), windowSeconds: 30, routes };
    void redisClient.set(timingKey, JSON.stringify(summary), { EX: 90 }).catch(() => {});
  }, 30_000);
  timer.unref();
  return timer;
}
