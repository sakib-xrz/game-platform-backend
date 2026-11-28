-- Single statement on purpose: CONCURRENTLY cannot run inside a transaction
-- and does not block bet inserts while the index is built.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "wallet_ledger_created_at_idx" ON "wallet_ledger"("created_at");
