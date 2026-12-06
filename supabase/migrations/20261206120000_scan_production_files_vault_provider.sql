-- Allow PRIVATE_VAULT provider on scan_production_files (matches upload endpoint & VPS schema)
ALTER TABLE public.scan_production_files
  DROP CONSTRAINT IF EXISTS scan_production_files_provider_check;

ALTER TABLE public.scan_production_files
  ADD CONSTRAINT scan_production_files_provider_check
  CHECK (provider = ANY (ARRAY['TELEGRAM'::text, 'STORAGE'::text, 'BRIDGE'::text, 'PRIVATE_VAULT'::text]));
