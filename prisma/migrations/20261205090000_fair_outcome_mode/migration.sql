-- Fair outcome mode. Only adds one column; existing rows keep 'steered',
-- so nothing changes until an admin switches a game to 'fair'.
ALTER TABLE "game_house_profit_configs"
    ADD COLUMN "outcome_mode" TEXT NOT NULL DEFAULT 'steered';

ALTER TABLE "game_house_profit_configs"
    ADD CONSTRAINT "game_house_profit_configs_outcome_mode_check"
    CHECK ("outcome_mode" IN ('fair', 'steered'));
