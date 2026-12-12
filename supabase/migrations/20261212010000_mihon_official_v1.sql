-- Official Mihon Extension v1: OAuth2 PKCE Device Flow, Refresh Rotation & Validated Reading Sessions
-- Additive migration compatible with PostgreSQL and YugabyteDB (YSQL)

ALTER TABLE public.mihon_tokens
  ADD COLUMN IF NOT EXISTS refresh_token_hash text,
  ADD COLUMN IF NOT EXISTS refresh_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS client_kind text NOT NULL DEFAULT 'mihon_extension',
  ADD COLUMN IF NOT EXISTS last_used_at timestamptz,
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_mihon_tokens_refresh_hash
  ON public.mihon_tokens (refresh_token_hash)
  WHERE refresh_token_hash IS NOT NULL AND revoked = false;

CREATE TABLE IF NOT EXISTS public.mihon_auth_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code_hash text NOT NULL UNIQUE,
  user_code text NOT NULL UNIQUE,
  code_challenge text NOT NULL,
  code_challenge_method text NOT NULL DEFAULT 'S256' CHECK (code_challenge_method = 'S256'),
  device_name text NOT NULL DEFAULT 'Mihon Android',
  client_kind text NOT NULL DEFAULT 'mihon_extension',
  scopes text[] NOT NULL DEFAULT ARRAY['catalog:read', 'profile:read', 'progress:sync', 'adult:check'],
  user_id uuid REFERENCES public.members(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'DENIED', 'CONSUMED')),
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mihon_auth_codes_user_code_pending
  ON public.mihon_auth_codes (user_code)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_mihon_auth_codes_expires_at
  ON public.mihon_auth_codes (expires_at);

CREATE TABLE IF NOT EXISTS public.mihon_reading_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  chapter_id uuid NOT NULL REFERENCES public.chapters(id) ON DELETE CASCADE,
  token_id uuid REFERENCES public.mihon_tokens(id) ON DELETE SET NULL,
  session_token_hash text NOT NULL UNIQUE,
  client_kind text NOT NULL DEFAULT 'nox_app',
  total_pages integer NOT NULL DEFAULT 1,
  max_page_seen integer NOT NULL DEFAULT 1,
  heartbeat_count integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_mihon_reading_sessions_user_active
  ON public.mihon_reading_sessions (user_id, chapter_id, expires_at DESC)
  WHERE completed_at IS NULL;

ALTER TABLE public.mihon_auth_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mihon_reading_sessions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mihon_auth_codes TO nox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mihon_reading_sessions TO nox_app;
  END IF;
END $$;
