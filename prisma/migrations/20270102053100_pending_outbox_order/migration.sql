-- Ordered claims need only unpublished events, even on a large archive.
CREATE INDEX CONCURRENTLY IF NOT EXISTS outbox_events_pending_created_idx
ON public.outbox_events (created_at) WHERE status = 'pending';
