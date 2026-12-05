-- Balance system: daily small-margin pacing (no fixed monthly amount) and an
-- optional per-round cap. The existing row switches to daily_margin at 3%,
-- with room up to 110% RTP so a day that ran too profitable can pay back.
ALTER TABLE "house_balance_config"
    ADD COLUMN "pacing_mode" TEXT NOT NULL DEFAULT 'daily_margin',
    ADD COLUMN "target_margin_pct" DOUBLE PRECISION NOT NULL DEFAULT 3,
    ADD COLUMN "use_round_cap" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "house_balance_config"
    ADD CONSTRAINT "house_balance_config_pacing_mode_check" CHECK ("pacing_mode" IN ('daily_margin', 'monthly_target')),
    ADD CONSTRAINT "house_balance_config_margin_check" CHECK ("target_margin_pct" >= 0 AND "target_margin_pct" <= 20);

ALTER TABLE "house_balance_config" DROP CONSTRAINT "house_balance_config_rtp_check";
ALTER TABLE "house_balance_config"
    ADD CONSTRAINT "house_balance_config_rtp_check" CHECK ("rtp_min_pct" >= 80 AND "rtp_max_pct" <= 130 AND "rtp_min_pct" <= "rtp_max_pct");

ALTER TABLE "house_balance_config" ALTER COLUMN "rtp_max_pct" SET DEFAULT 110;
UPDATE "house_balance_config" SET "rtp_max_pct" = 110 WHERE "id" = 'global' AND "rtp_max_pct" = 100;
