-- Keep recently inserted bets visible to index-only counts. At 2M rows,
-- 0.003 plus the standard 1000-row threshold is about 7000 new bets.
-- This changes only when an insert-driven autovacuum becomes eligible.
ALTER TABLE public.greedy_bets SET (autovacuum_vacuum_insert_scale_factor = 0.003);
ALTER TABLE public.greedy_classic_bets SET (autovacuum_vacuum_insert_scale_factor = 0.003);
ALTER TABLE public.teen_patti_bets SET (autovacuum_vacuum_insert_scale_factor = 0.003);
ALTER TABLE public.lucky_77_bets SET (autovacuum_vacuum_insert_scale_factor = 0.003);
