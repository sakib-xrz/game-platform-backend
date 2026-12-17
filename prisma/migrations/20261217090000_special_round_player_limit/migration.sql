-- Special rounds only when few real players are in the round.
-- Additive only: a new table; no existing row or setting changes.
-- Missing row = the built-in default (at most 3 real players).

-- CreateTable
CREATE TABLE "special_round_game_settings" (
    "game_code" TEXT NOT NULL,
    "max_real_players" INTEGER NOT NULL,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "special_round_game_settings_pkey" PRIMARY KEY ("game_code")
);

ALTER TABLE "special_round_game_settings" ADD CONSTRAINT "special_round_game_settings_max_real_players_check" CHECK ("max_real_players" >= 0);
