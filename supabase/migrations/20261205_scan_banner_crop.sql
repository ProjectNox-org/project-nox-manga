-- P0 Scan Settings Audit: Non-destructive banner crop & framing metadata
ALTER TABLE public.scans
  ADD COLUMN IF NOT EXISTS banner_crop jsonb;

COMMENT ON COLUMN public.scans.banner_crop IS
  'Non-destructive banner framing metadata (viewMode, cropMode, x, y, zoom) rendered across workspace and public pages.';
