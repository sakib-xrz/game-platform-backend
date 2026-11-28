-- Single statement on purpose: CONCURRENTLY cannot run inside a transaction
-- and does not block bet inserts while the index is built.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "greedy_classic_bets_created_at_idx" ON "greedy_classic_bets"("created_at");
