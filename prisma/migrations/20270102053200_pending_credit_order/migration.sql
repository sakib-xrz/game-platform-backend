-- Match the dispatcher's oldest-due credit queue, excluding terminal rows.
CREATE INDEX CONCURRENTLY IF NOT EXISTS seamless_pending_credit_created_idx
ON public.seamless_wallet_transfers (created_at) WHERE direction = 'credit' AND status = 'pending';
