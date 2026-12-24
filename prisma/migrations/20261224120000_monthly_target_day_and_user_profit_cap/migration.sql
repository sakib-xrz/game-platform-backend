-- Monthly company profit target deadline day (default 20th) and per-user
-- monthly net profit cap (default 10 lakh = 1,000,000 coins), plus an optional
-- per-player small_wins_only override for accounts already in large profit.
ALTER TABLE "house_balance_config"
    ADD COLUMN "monthly_target_day" INTEGER NOT NULL DEFAULT 20,
    ADD COLUMN "max_user_monthly_profit_coins" BIGINT NOT NULL DEFAULT 1000000;

ALTER TABLE "house_balance_config"
    ADD CONSTRAINT "house_balance_config_target_day_check" CHECK ("monthly_target_day" >= 1 AND "monthly_target_day" <= 31),
    ADD CONSTRAINT "house_balance_config_user_monthly_profit_check" CHECK ("max_user_monthly_profit_coins" >= 0);

ALTER TABLE "game_player_risk_states"
    ADD COLUMN "small_wins_only" BOOLEAN NOT NULL DEFAULT false;
