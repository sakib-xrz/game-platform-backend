-- Dashboard rollups: the dashboard reads these small tables instead of
-- scanning every bet. Filled incrementally by the analytics rollup worker.
CREATE TABLE IF NOT EXISTS "analytics_daily_totals" (
    "stat_date" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "bet_amount" BIGINT NOT NULL DEFAULT 0,
    "bet_count" BIGINT NOT NULL DEFAULT 0,
    "payout_amount" BIGINT NOT NULL DEFAULT 0,
    "refund_amount" BIGINT NOT NULL DEFAULT 0,
    "deposit_amount" BIGINT NOT NULL DEFAULT 0,
    "deposit_count" BIGINT NOT NULL DEFAULT 0,
    "withdrawal_amount" BIGINT NOT NULL DEFAULT 0,
    "withdrawal_count" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "analytics_daily_totals_pkey" PRIMARY KEY ("stat_date", "bucket")
);

CREATE TABLE IF NOT EXISTS "analytics_daily_users" (
    "stat_date" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "bet_total" BIGINT NOT NULL DEFAULT 0,
    "bet_count" BIGINT NOT NULL DEFAULT 0,
    "won" BIGINT NOT NULL DEFAULT 0,
    "refunded" BIGINT NOT NULL DEFAULT 0,
    "coins_added" BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT "analytics_daily_users_pkey" PRIMARY KEY ("stat_date", "user_id")
);
CREATE INDEX IF NOT EXISTS "analytics_daily_users_user_id_stat_date_idx" ON "analytics_daily_users"("user_id", "stat_date");

CREATE TABLE IF NOT EXISTS "analytics_rollup_state" (
    "source" TEXT NOT NULL,
    "watermark" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "analytics_rollup_state_pkey" PRIMARY KEY ("source")
);

-- created_at indexes on the small source tables (big ones use CONCURRENTLY in separate migrations).
CREATE INDEX IF NOT EXISTS "greedy_user_payouts_created_at_idx" ON "greedy_user_payouts"("created_at");
CREATE INDEX IF NOT EXISTS "greedy_classic_user_payouts_created_at_idx" ON "greedy_classic_user_payouts"("created_at");
CREATE INDEX IF NOT EXISTS "lucky_77_user_payouts_created_at_idx" ON "lucky_77_user_payouts"("created_at");
CREATE INDEX IF NOT EXISTS "teen_patti_user_payouts_created_at_idx" ON "teen_patti_user_payouts"("created_at");
CREATE INDEX IF NOT EXISTS "greedy_user_refunds_created_at_idx" ON "greedy_user_refunds"("created_at");
CREATE INDEX IF NOT EXISTS "greedy_classic_user_refunds_created_at_idx" ON "greedy_classic_user_refunds"("created_at");
CREATE INDEX IF NOT EXISTS "lucky_77_user_refunds_created_at_idx" ON "lucky_77_user_refunds"("created_at");
CREATE INDEX IF NOT EXISTS "teen_patti_user_refunds_created_at_idx" ON "teen_patti_user_refunds"("created_at");
CREATE INDEX IF NOT EXISTS "platform_coin_deposits_created_at_idx" ON "platform_coin_deposits"("created_at");
CREATE INDEX IF NOT EXISTS "platform_coin_withdrawals_created_at_idx" ON "platform_coin_withdrawals"("created_at");
