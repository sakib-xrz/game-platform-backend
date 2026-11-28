-- Limits that used to be hard-coded in the profit engine, now admin-editable.
-- Defaults equal the old hard-coded values, so behaviour does not change.
ALTER TABLE "game_house_profit_configs"
  ADD COLUMN IF NOT EXISTS "anti_profit_exit_enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "round_payout_cap_pct_of_daily_loss" DOUBLE PRECISION NOT NULL DEFAULT 10.0,
  ADD COLUMN IF NOT EXISTS "weekly_recovery_payout_cap_pct" DOUBLE PRECISION NOT NULL DEFAULT 20.0,
  ADD COLUMN IF NOT EXISTS "weekly_min_wagered_coins" BIGINT NOT NULL DEFAULT 100000,
  ADD COLUMN IF NOT EXISTS "rtp_floor_pct" DOUBLE PRECISION NOT NULL DEFAULT 20.0,
  ADD COLUMN IF NOT EXISTS "rtp_ceiling_pct" DOUBLE PRECISION NOT NULL DEFAULT 60.0,
  ADD COLUMN IF NOT EXISTS "give_back_rtp_ceiling_pct" DOUBLE PRECISION NOT NULL DEFAULT 80.0;
