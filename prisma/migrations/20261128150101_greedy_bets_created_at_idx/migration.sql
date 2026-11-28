-- Single statement on purpose: CONCURRENTLY cannot run inside a transaction
-- and does not block bet inserts while the index is built.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "greedy_bets_created_at_idx" ON "greedy_bets"("created_at");
