-- The public snapshot filters by game code through a join, so the existing
-- (game_id, round_number) key cannot provide its global round order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "greedy_classic_rounds_round_number_idx" ON "public"."greedy_classic_rounds" ("round_number");
