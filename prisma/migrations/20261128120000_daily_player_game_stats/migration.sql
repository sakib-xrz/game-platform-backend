-- Per-player, per-game, per-day stats used for unique daily players and the
-- configurable give-back window (replaces the never-reset rolling_8d_* columns).
CREATE TABLE IF NOT EXISTS "daily_player_game_stats" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "game_code" TEXT NOT NULL,
    "stat_date" TEXT NOT NULL,
    "total_wagered" BIGINT NOT NULL DEFAULT 0,
    "total_paid_out" BIGINT NOT NULL DEFAULT 0,
    "total_bets" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_player_game_stats_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "daily_player_game_stats_user_id_game_code_stat_date_key"
  ON "daily_player_game_stats"("user_id", "game_code", "stat_date");
CREATE INDEX IF NOT EXISTS "daily_player_game_stats_stat_date_game_code_idx"
  ON "daily_player_game_stats"("stat_date", "game_code");
CREATE INDEX IF NOT EXISTS "daily_player_game_stats_user_id_stat_date_idx"
  ON "daily_player_game_stats"("user_id", "stat_date");
