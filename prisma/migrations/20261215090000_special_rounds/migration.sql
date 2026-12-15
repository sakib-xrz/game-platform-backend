-- Daily special rounds (Greedy SALAD/PIZZA, Monk Wheel FRUITS/JACKPOT).
-- Additive only: existing rows keep their values and no setting changes.
--
-- 1. A special round has no single winning option: its result row stores the
--    special type and the winning group instead, so winning_option_version_id
--    becomes nullable. A CHECK keeps every row exactly one of the two kinds.
-- 2. special_round_configs: admin settings per game and type (missing row =
--    built-in defaults).
-- 3. special_round_manual_triggers: demo/staging "next round = special".
-- 4. house_special_round_daily_stats: special-round money per day and type,
--    so reports can show it and profit/loss steering can leave it out.

-- AlterTable
ALTER TABLE "greedy_round_results" ADD COLUMN     "special_option_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "special_probability_ppb" INTEGER,
ADD COLUMN     "special_type" TEXT,
ALTER COLUMN "winning_option_version_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "greedy_classic_round_results" ADD COLUMN     "special_option_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "special_probability_ppb" INTEGER,
ADD COLUMN     "special_type" TEXT,
ALTER COLUMN "winning_option_version_id" DROP NOT NULL;

-- CreateTable
CREATE TABLE "special_round_configs" (
    "id" TEXT NOT NULL,
    "game_code" TEXT NOT NULL,
    "special_type" TEXT NOT NULL,
    "expected_per_day" DOUBLE PRECISION NOT NULL,
    "option_codes" TEXT[],
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "special_round_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "special_round_manual_triggers" (
    "id" TEXT NOT NULL,
    "game_code" TEXT NOT NULL,
    "special_type" TEXT NOT NULL,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumed_round_id" TEXT,
    "consumed_at" TIMESTAMP(3),

    CONSTRAINT "special_round_manual_triggers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "house_special_round_daily_stats" (
    "game_code" TEXT NOT NULL,
    "stat_date" TEXT NOT NULL,
    "special_type" TEXT NOT NULL,
    "rounds" INTEGER NOT NULL DEFAULT 0,
    "total_wagered" BIGINT NOT NULL DEFAULT 0,
    "total_paid_out" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "house_special_round_daily_stats_pkey" PRIMARY KEY ("game_code","stat_date","special_type")
);

-- CreateIndex
CREATE UNIQUE INDEX "special_round_configs_game_code_special_type_key" ON "special_round_configs"("game_code", "special_type");

-- CreateIndex
CREATE UNIQUE INDEX "special_round_manual_triggers_consumed_round_id_key" ON "special_round_manual_triggers"("consumed_round_id");

-- CreateIndex
CREATE INDEX "special_round_manual_triggers_game_code_consumed_round_id_c_idx" ON "special_round_manual_triggers"("game_code", "consumed_round_id", "created_at");

-- CreateIndex
CREATE INDEX "greedy_round_results_special_type_generated_at_idx" ON "greedy_round_results"("special_type", "generated_at");

-- CreateIndex
CREATE INDEX "greedy_classic_round_results_special_type_generated_at_idx" ON "greedy_classic_round_results"("special_type", "generated_at");


-- Exactly one kind of result: a normal winner, or a special type with a non-empty group.
ALTER TABLE "greedy_round_results" ADD CONSTRAINT "greedy_round_results_winner_kind_check" CHECK (
  ("special_type" IS NULL AND "winning_option_version_id" IS NOT NULL)
  OR ("special_type" IS NOT NULL AND "winning_option_version_id" IS NULL AND cardinality("special_option_ids") > 0)
) NOT VALID;
ALTER TABLE "greedy_classic_round_results" ADD CONSTRAINT "greedy_classic_round_results_winner_kind_check" CHECK (
  ("special_type" IS NULL AND "winning_option_version_id" IS NOT NULL)
  OR ("special_type" IS NOT NULL AND "winning_option_version_id" IS NULL AND cardinality("special_option_ids") > 0)
) NOT VALID;
-- Validate separately so the existing rows are checked without blocking writes.
ALTER TABLE "greedy_round_results" VALIDATE CONSTRAINT "greedy_round_results_winner_kind_check";
ALTER TABLE "greedy_classic_round_results" VALIDATE CONSTRAINT "greedy_classic_round_results_winner_kind_check";
ALTER TABLE "special_round_configs" ADD CONSTRAINT "special_round_configs_expected_check" CHECK ("expected_per_day" >= 0);
