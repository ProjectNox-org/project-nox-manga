-- Freeform Discord-style chat categories decoupled from display labels,
-- preserving existing channels, messages, mentions, and Scan isolation.

CREATE TABLE IF NOT EXISTS public.scan_chat_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scan_id uuid NOT NULL REFERENCES public.scans(id) ON DELETE CASCADE,
  name text NOT NULL,
  display_order integer NOT NULL DEFAULT 0,
  created_by uuid REFERENCES public.members(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS scan_chat_categories_scan_name_ci_uidx
  ON public.scan_chat_categories (scan_id, lower(btrim(name)));

CREATE INDEX IF NOT EXISTS idx_scan_chat_categories_scan_order
  ON public.scan_chat_categories (scan_id, display_order, created_at);

ALTER TABLE public.scan_channels
  ADD COLUMN IF NOT EXISTS category_id uuid REFERENCES public.scan_chat_categories(id) ON DELETE SET NULL;

-- Idempotent backfill: preserve original case/label of distinct existing non-empty categories
INSERT INTO public.scan_chat_categories (scan_id, name, display_order)
SELECT
  scan_id,
  (array_agg(btrim(category) ORDER BY display_order ASC, created_at ASC))[1] AS name,
  COALESCE(min(display_order), 0) AS display_order
FROM public.scan_channels
WHERE category IS NOT NULL
  AND btrim(category) <> ''
  AND lower(btrim(category)) <> 'sem categoria'
GROUP BY scan_id, lower(btrim(category))
ON CONFLICT (scan_id, lower(btrim(name))) DO NOTHING;

UPDATE public.scan_channels ch
SET category_id = cat.id
FROM public.scan_chat_categories cat
WHERE ch.scan_id = cat.scan_id
  AND ch.category_id IS NULL
  AND ch.category IS NOT NULL
  AND lower(btrim(ch.category)) = lower(btrim(cat.name));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.scan_chat_categories TO nox_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_readonly') THEN
    GRANT SELECT ON public.scan_chat_categories TO nox_readonly;
  END IF;
END $$;
