-- Hard daily cap on special rounds per game (all types together).
-- Additive only: one nullable column; existing rows keep their values
-- (null = the built-in default).

-- AlterTable
ALTER TABLE "special_round_game_settings" ADD COLUMN "max_specials_per_day" INTEGER;

ALTER TABLE "special_round_game_settings" ADD CONSTRAINT "special_round_game_settings_max_specials_per_day_check" CHECK ("max_specials_per_day" IS NULL OR "max_specials_per_day" >= 0);
