-- Add dedicated editorial_version column so non-editorial background writes
-- (views_total increments, Importer sync, chapter touches) never cause false
-- 409 concurrency conflicts while still detecting concurrent human edits.
ALTER TABLE public.works
  ADD COLUMN IF NOT EXISTS editorial_version bigint NOT NULL DEFAULT 1;
