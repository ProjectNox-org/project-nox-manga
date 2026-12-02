BEGIN;
-- Parity with supabase/migrations/20261129220000_account_security.sql.
-- Additive only: deployment must run this before the session-security code,
-- and must be validated against the target schema before any deploy.
CREATE TABLE IF NOT EXISTS public.member_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  user_agent text,
  ip text,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS member_sessions_user_last_seen_idx ON public.member_sessions (user_id, last_seen_at DESC);
CREATE TABLE IF NOT EXISTS public.member_totp (
  user_id uuid PRIMARY KEY REFERENCES public.members(id) ON DELETE CASCADE,
  secret text NOT NULL,
  enabled_at timestamptz,
  last_used_step bigint,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.member_recovery_codes (
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, code_hash)
);
COMMIT;
