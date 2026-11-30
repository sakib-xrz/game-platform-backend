-- Company profit/loss plans. Only adds new tables; nothing existing changes.
CREATE TABLE "house_outcome_plans" (
    "id" TEXT NOT NULL,
    "group_id" TEXT NOT NULL,
    "game_code" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "target_bps" INTEGER NOT NULL,
    "loss_budget_coins" BIGINT,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "end_reason" TEXT,
    "reason" TEXT NOT NULL,
    "created_by_admin_id" TEXT,
    "ended_by_admin_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "house_outcome_plans_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "house_outcome_plans_game_check" CHECK ("game_code" IN ('greedy', 'greedy-classic', 'lucky-77', 'teen-patti')),
    CONSTRAINT "house_outcome_plans_status_check" CHECK ("status" IN ('active', 'completed', 'stopped')),
    CONSTRAINT "house_outcome_plans_budget_check" CHECK ("loss_budget_coins" IS NULL OR "loss_budget_coins" > 0),
    CONSTRAINT "house_outcome_plans_time_check" CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at"),
    CONSTRAINT "house_outcome_plans_target_check" CHECK (
        ("direction" = 'profit' AND "target_bps" BETWEEN 0 AND 9000)
        OR ("direction" = 'loss' AND "target_bps" BETWEEN 100 AND 3000
            AND "loss_budget_coins" IS NOT NULL AND "ends_at" IS NOT NULL
            AND "ends_at" <= "starts_at" + INTERVAL '7 days')
    )
);

CREATE INDEX "house_outcome_plans_game_code_created_at_idx" ON "house_outcome_plans"("game_code", "created_at");
CREATE INDEX "house_outcome_plans_status_idx" ON "house_outcome_plans"("status");
CREATE INDEX "house_outcome_plans_group_id_idx" ON "house_outcome_plans"("group_id");

-- At most one running (or scheduled) plan per game.
CREATE UNIQUE INDEX "house_outcome_plans_one_active_per_game" ON "house_outcome_plans"("game_code") WHERE "status" = 'active';

CREATE TABLE "house_outcome_plan_rounds" (
    "id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "game_code" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'reserved',
    "reserved_stake" BIGINT NOT NULL,
    "reserved_payout" BIGINT NOT NULL,
    "actual_stake" BIGINT NOT NULL DEFAULT 0,
    "actual_payout" BIGINT NOT NULL DEFAULT 0,
    "human_user_ids" TEXT[],
    "target_reachable" BOOLEAN NOT NULL,
    "limited" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settled_at" TIMESTAMP(3),

    CONSTRAINT "house_outcome_plan_rounds_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "house_outcome_plan_rounds_status_check" CHECK ("status" IN ('reserved', 'settled', 'void')),
    CONSTRAINT "house_outcome_plan_rounds_amount_check" CHECK ("reserved_stake" > 0 AND "reserved_payout" >= 0 AND "actual_stake" >= 0 AND "actual_payout" >= 0),
    CONSTRAINT "house_outcome_plan_rounds_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "house_outcome_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "house_outcome_plan_rounds_game_code_round_id_key" ON "house_outcome_plan_rounds"("game_code", "round_id");
CREATE INDEX "house_outcome_plan_rounds_plan_id_status_idx" ON "house_outcome_plan_rounds"("plan_id", "status");

CREATE TABLE "house_outcome_plan_daily_stats" (
    "game_code" TEXT NOT NULL,
    "stat_date" TEXT NOT NULL,
    "total_wagered" BIGINT NOT NULL DEFAULT 0,
    "total_paid_out" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "house_outcome_plan_daily_stats_pkey" PRIMARY KEY ("game_code", "stat_date")
);
