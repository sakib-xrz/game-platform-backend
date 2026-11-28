-- Teen Patti winner payout becomes a config value (was hard-coded 2.00x).
ALTER TABLE "teen_patti_config_versions"
  ADD COLUMN IF NOT EXISTS "winner_payout_bps" INTEGER NOT NULL DEFAULT 20000;
