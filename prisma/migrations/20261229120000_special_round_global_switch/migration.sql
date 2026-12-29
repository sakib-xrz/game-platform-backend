-- One central on/off switch for special rounds in every game.
-- Additive only: a new table; no row means "on", so nothing changes until an admin turns it off.

-- CreateTable
CREATE TABLE "special_round_global_settings" (
    "id" TEXT NOT NULL DEFAULT 'global',
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "special_round_global_settings_pkey" PRIMARY KEY ("id")
);
