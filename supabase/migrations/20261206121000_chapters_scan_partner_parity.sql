-- Homologation local parity with production public.chapters & storage_router:
-- Production already has is_fresh_release (default true), allows SCAN_PARTNER origin,
-- and retains only the bigint overload of record_shard_upload_result.
ALTER TABLE public.chapters ADD COLUMN IF NOT EXISTS is_fresh_release boolean NOT NULL DEFAULT true;
ALTER TABLE public.chapters DROP CONSTRAINT IF EXISTS chapters_origin_check;
DROP FUNCTION IF EXISTS public.record_shard_upload_result(uuid, boolean, integer, integer, integer, integer);
