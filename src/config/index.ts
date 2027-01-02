import dotenv from 'dotenv';

dotenv.config();

const parsePositiveInt = (
  value: string | undefined,
  fallback: number,
): number => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const parseNonNegativeNumber = (
  value: string | undefined,
  fallback: number,
): number => {
  const parsed = Number(value);
  return value !== undefined && value.trim() !== '' && Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : fallback;
};

const KNOWN_NODE_ENVS = new Set(['development', 'production', 'test']);
const raw_node_env = process.env.NODE_ENV || 'development';
if (!KNOWN_NODE_ENVS.has(raw_node_env)) {
  console.warn(
    `[config] Unknown NODE_ENV "${raw_node_env}". Use development, production or test.`,
  );
}

/**
 * The unsigned X-User-Id header lets any caller act as any local-wallet
 * player. It is never honoured in production, whatever the env says.
 */
const resolveAllowDevIdentityHeader = (): boolean => {
  const requested =
    (process.env.ALLOW_DEV_IDENTITY_HEADER || 'false').toLowerCase() === 'true';
  if (requested && raw_node_env === 'production') {
    console.warn(
      '[config] ALLOW_DEV_IDENTITY_HEADER=true is ignored in production.',
    );
    return false;
  }
  return requested;
};

const isLocalOrigin = (origin: string): boolean =>
  /localhost|127\.0\.0\.1/i.test(origin);

/** Prefer GAME_FRONTEND_URL; else first non-local CORS origin; else env-aware default. */
const resolveGameFrontendUrl = (): string => {
  const explicit = process.env.GAME_FRONTEND_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, '');

  const cors_origins = (process.env.CORS_ORIGIN || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const public_origin = cors_origins.find((origin) => !isLocalOrigin(origin));
  if (public_origin) return public_origin.replace(/\/$/, '');

  const node_env = process.env.NODE_ENV || 'development';
  return node_env === 'production'
    ? 'https://game.maxlived.net'
    : 'http://localhost:3000';
};

const config = {
  port: Number(process.env.PORT) || 8000,
  node_env: process.env.NODE_ENV || 'development',
  nodeEnv: process.env.NODE_ENV || 'development',
  database_url: process.env.DATABASE_URL || '',
  redis_url: process.env.REDIS_URL || 'redis://localhost:6379',
  // Comma-separated. Set CORS_ORIGIN in prod to include https://game.maxlived.net
  cors_origin:
    process.env.CORS_ORIGIN || 'http://localhost:3000,https://game.maxlived.net',
  /** Public game WebView origin used in sync `launch_url`. */
  game_frontend_url: resolveGameFrontendUrl(),
  admin_api_key: process.env.ADMIN_API_KEY || '',
  allow_dev_identity_header: resolveAllowDevIdentityHeader(),
  // How long after its 15-minute expiry a host-signed player token may still
  // identify the player of an already-open game session (default 24h).
  player_token_session_grace_seconds: parsePositiveInt(
    process.env.PLAYER_TOKEN_SESSION_GRACE_SECONDS,
    24 * 60 * 60,
  ),
  /** Time zone that defines the business day for profit stats and limits. */
  business_timezone: process.env.BUSINESS_TIMEZONE?.trim() || 'Asia/Dhaka',
  worker_instance_id:
    process.env.WORKER_INSTANCE_ID || `greedy-worker-${process.pid}`,
  worker_health_port: parsePositiveInt(
    process.env.WORKER_HEALTH_PORT,
    process.env.NODE_ENV === 'production'
      ? Number(process.env.PORT) || 8000
      : 8001,
  ),
  greedy_worker_poll_ms: parsePositiveInt(
    process.env.GREEDY_WORKER_POLL_MS,
    200,
  ),
  wallet_credit_concurrency: Math.min(24, parsePositiveInt(process.env.WALLET_CREDIT_CONCURRENCY, 16)),
  outbox_poll_ms: parsePositiveInt(process.env.OUTBOX_POLL_MS, 150),
  ops_alert_webhook_url:
    process.env.OPS_ALERT_WEBHOOK_URL || process.env.ADMIN_WEBHOOK_URL || '',
  ops_alert_webhook_secret:
    process.env.OPS_ALERT_WEBHOOK_SECRET ||
    process.env.ADMIN_WEBHOOK_SECRET ||
    '',
  ops_alert_webhook_timeout_ms: parsePositiveInt(
    process.env.OPS_ALERT_WEBHOOK_TIMEOUT_MS ||
      process.env.ADMIN_WEBHOOK_TIMEOUT_MS,
    5000,
  ),
  ops_alert_webhook_max_attempts: parsePositiveInt(
    process.env.OPS_ALERT_WEBHOOK_MAX_ATTEMPTS,
    4,
  ),
  /**
   * Daily special rounds. Each round draws independently: the admin's
   * "expected per day" divided by the game's observed rounds per day.
   */
  special_rounds: {
    /** Highest "expected per day" an admin may set for one special type. */
    max_expected_per_day: parseNonNegativeNumber(process.env.SPECIAL_ROUND_MAX_EXPECTED_PER_DAY, 48),
    /**
     * A special round is drawn only when at most this many real players bet
     * in the round. Used until an admin saves a value for the game.
     */
    default_max_real_players: parseNonNegativeNumber(process.env.SPECIAL_ROUND_DEFAULT_MAX_REAL_PLAYERS, 3),
    /**
     * Hard cap: at most this many special rounds per game per Dhaka day (all
     * types together). Used until an admin saves a value for the game.
     */
    default_max_specials_per_day: parseNonNegativeNumber(process.env.SPECIAL_ROUND_DEFAULT_MAX_PER_DAY, 2),
    /** Highest daily cap an admin may set. */
    max_specials_per_day_limit: parsePositiveInt(process.env.SPECIAL_ROUND_MAX_PER_DAY_LIMIT, 48),
    /** Highest player limit an admin may set. */
    max_real_players_limit: parsePositiveInt(process.env.SPECIAL_ROUND_MAX_REAL_PLAYERS_LIMIT, 100),
    /** Admin warning when a special adds more than this % of stake to any option's return. */
    rtp_warning_pct: parseNonNegativeNumber(process.env.SPECIAL_ROUND_RTP_WARNING_PCT, 2),
    /** Recent rounds used to measure the game's real round cycle. */
    cycle_sample_rounds: parsePositiveInt(process.env.SPECIAL_ROUND_CYCLE_SAMPLE_ROUNDS, 300),
    /** Fewer observed rounds than this falls back to the config's phase durations. */
    cycle_min_samples: parsePositiveInt(process.env.SPECIAL_ROUND_CYCLE_MIN_SAMPLES, 20),
    /** How long a measured rounds-per-day figure is reused. */
    cycle_cache_ms: parsePositiveInt(process.env.SPECIAL_ROUND_CYCLE_CACHE_MS, 10 * 60 * 1000),
    /**
     * "Next round = special" test trigger. Off in production unless
     * SPECIAL_ROUND_MANUAL_TRIGGER=true; super admins only, always audited.
     */
    manual_trigger_enabled:
      (process.env.SPECIAL_ROUND_MANUAL_TRIGGER ?? (raw_node_env === 'production' ? 'false' : 'true'))
        .toLowerCase() === 'true',
  },
  cloudflareR2: {
    account_id: process.env.CLOUDFLARE_R2_ACCOUNT_ID || '',
    access_key_id: process.env.CLOUDFLARE_R2_ACCESS_KEY_ID || '',
    secret_access_key: process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY || '',
    bucket_name: process.env.CLOUDFLARE_R2_BUCKET_NAME || '',
    public_url: process.env.CLOUDFLARE_R2_PUBLIC_URL || '',
  },
};

export default config;
