-- Balance system settings (one row). Additive only: the row starts disabled,
-- so nothing changes until an admin switches it on.
CREATE TABLE "house_balance_config" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "monthly_profit_target_coins" BIGINT NOT NULL DEFAULT 1500000,
    "rtp_min_pct" DOUBLE PRECISION NOT NULL DEFAULT 90,
    "rtp_max_pct" DOUBLE PRECISION NOT NULL DEFAULT 100,
    "rtp_override_pct" DOUBLE PRECISION,
    "global_daily_loss_limit_coins" BIGINT NOT NULL DEFAULT 500000,
    "month_floor_coins" BIGINT NOT NULL DEFAULT -500000,
    "win_style" TEXT NOT NULL DEFAULT 'balanced',
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "house_balance_config_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "house_balance_config_single_row" CHECK ("id" = 'global'),
    CONSTRAINT "house_balance_config_win_style_check" CHECK ("win_style" IN ('frequent_small', 'balanced', 'rare_big')),
    CONSTRAINT "house_balance_config_rtp_check" CHECK ("rtp_min_pct" >= 80 AND "rtp_max_pct" <= 105 AND "rtp_min_pct" <= "rtp_max_pct"),
    CONSTRAINT "house_balance_config_limits_check" CHECK ("monthly_profit_target_coins" >= 0 AND "global_daily_loss_limit_coins" >= 0)
);

INSERT INTO "house_balance_config" ("id", "updated_at") VALUES ('global', CURRENT_TIMESTAMP);
