-- Wallet sync and the bet precheck only look for outstanding transfers.
-- Keep the terminal debit and payout archive out of this lookup.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "seamless_wallet_transfers_open_user_round_idx"
ON "public"."seamless_wallet_transfers" ("user_id", "round_id")
WHERE "status" IN ('pending', 'processing');
