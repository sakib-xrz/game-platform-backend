-- Admin-set "let this player win back N coins" targets (see PlayerWinTarget).
CREATE TABLE "player_win_targets" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "game_code" TEXT NOT NULL DEFAULT 'all',
    "target_coins" BIGINT NOT NULL,
    "won_coins" BIGINT NOT NULL DEFAULT 0,
    "win_chance_pct" INTEGER NOT NULL DEFAULT 70,
    "status" TEXT NOT NULL DEFAULT 'active',
    "reason" TEXT NOT NULL,
    "created_by_admin_id" TEXT,
    "ended_by_admin_id" TEXT,
    "rounds_played" INTEGER NOT NULL DEFAULT 0,
    "rounds_won" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),

    CONSTRAINT "player_win_targets_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "player_win_targets_user_id_status_idx" ON "player_win_targets"("user_id", "status");
CREATE INDEX "player_win_targets_status_created_at_idx" ON "player_win_targets"("status", "created_at");

-- At most one running target per player.
CREATE UNIQUE INDEX "player_win_targets_one_active_per_user" ON "player_win_targets"("user_id") WHERE "status" = 'active';
