import { BetTiming, betTimingKey, collectBetTimings } from '@/utils/bet-timing';
import type { RequestHandler } from 'express';
import { collectTimings, recordRouteTiming } from '@/utils/player-latency';
import { ERROR_CODES } from '@/errors/error-codes';
import { redisClient } from '@/infrastructure/redis/redis.client';

// Fixed route labels only. Never persist a URL, player identifier, token,
// request body or balance. Sampling is bounded and outside the response path.
const games = /^\/api\/v1\/games\/(greedy|greedy-classic|teen-patti|lucky-77)\/(snapshot|bets|my-bets|leaderboard|rounds(?:\/[^/]+)?)\/?$/;
const account = /^\/api\/v1\/(wallets\/me(?:\/transactions)?|integrations\/(?:session\/verify|wallet\/sync|games|launch))\/?$/;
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
    const bet = req.method === 'POST' && game?.[2] === 'bets' ? new BetTiming(game[1]!, start) : null;
    res.once('finish', () => {
      const code = res.statusCode === 429 ? 'RATE_LIMITED' : res.locals.playerErrorCode;
      bet?.finish(res.statusCode, code);
      const reason = res.statusCode >= 400 && errorCodes.has(code) ? ':' + code : '';
      const key = route + ':' + Math.floor(res.statusCode / 100) + 'xx' + reason;
      recordRouteTiming(key, performance.now() - start);
    });
    if (bet) {
      res.once('close', () => bet.finish(0));
      return bet.run(next);
    }
  }
  next();
};

export function startPlayerTimings(): NodeJS.Timeout {
  const timer = setInterval(() => {
    const routes = collectTimings();
    const bets = collectBetTimings();
    if (!redisClient.isReady) return;
    const at = new Date().toISOString();
    if (Object.keys(routes).length) {
      const summary = { version: 4, at, windowSeconds: 30, routes };
      void redisClient.set(timingKey, JSON.stringify(summary), { EX: 90 }).catch(() => {});
    }
    if (Object.keys(bets).length) {
      const window = JSON.stringify({ version: 1, at, windowSeconds: 30, bets });
      void redisClient.multi().lPush(betTimingKey, window).lTrim(betTimingKey, 0, 119)
        .expire(betTimingKey, 3600).exec().catch(() => {});
    }
  }, 30_000);
  timer.unref();
  return timer;
}
