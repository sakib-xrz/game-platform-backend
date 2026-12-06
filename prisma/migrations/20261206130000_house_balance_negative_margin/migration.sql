-- Allow a negative daily margin (the company deliberately pays players more
-- than it takes in, e.g. -2% = 102% RTP). The loss limits still apply.
ALTER TABLE "house_balance_config" DROP CONSTRAINT "house_balance_config_margin_check";
ALTER TABLE "house_balance_config"
    ADD CONSTRAINT "house_balance_config_margin_check" CHECK ("target_margin_pct" >= -10 AND "target_margin_pct" <= 20);
