BEGIN;

-- The YSQL plan does not carry 20261129233000_username_history.sql, so keep this
-- additive migration applicable to both plans (idempotent where it already exists).
CREATE TABLE IF NOT EXISTS public.member_username_history (
  old_username text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  changed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.member_username_history
  ADD COLUMN IF NOT EXISTS reserved_until timestamptz,
  ADD COLUMN IF NOT EXISTS reclaimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

UPDATE public.member_username_history
   SET reserved_until = changed_at + interval '72 hours'
 WHERE reserved_until IS NULL;

CREATE INDEX IF NOT EXISTS member_username_history_reserved_idx
  ON public.member_username_history (reserved_until)
  WHERE superseded_at IS NULL;

CREATE TABLE IF NOT EXISTS public.member_username_changes (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  old_username text NOT NULL,
  new_username text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recovery boolean NOT NULL DEFAULT false
);
ALTER TABLE public.member_username_changes
  ADD COLUMN IF NOT EXISTS recovery boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS member_username_changes_user_changed_idx
  ON public.member_username_changes (user_id, changed_at DESC);

-- Backfill preserves existing 30-day cooldowns; idempotent by natural key.
INSERT INTO public.member_username_changes (user_id, old_username, new_username, changed_at)
SELECT h.user_id, h.old_username, m.username, h.changed_at
  FROM public.member_username_history h
  JOIN public.members m ON m.id = h.user_id
 WHERE NOT EXISTS (
   SELECT 1 FROM public.member_username_changes c
    WHERE c.user_id = h.user_id AND c.old_username = h.old_username AND c.changed_at = h.changed_at
 );

ALTER TABLE public.member_username_changes ENABLE ROW LEVEL SECURITY;

DO $do$ BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.member_username_changes TO nox_app;
    GRANT USAGE, SELECT ON SEQUENCE public.member_username_changes_id_seq TO nox_app;
    REVOKE UPDATE, DELETE ON public.member_username_changes FROM nox_app;
    CREATE POLICY nox_app_read ON public.member_username_changes FOR SELECT TO nox_app USING (true);
    CREATE POLICY nox_app_insert ON public.member_username_changes FOR INSERT TO nox_app WITH CHECK (true);
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL; END $do$;

CREATE OR REPLACE FUNCTION public.new_member()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_username text := lower(trim(coalesce(new.raw_user_meta_data->>'username', '')));
  v_display_name text := trim(coalesce(new.raw_user_meta_data->>'display_name', ''));
  v_at timestamptz;
BEGIN
  -- Same global writer lock as the application protocol, taken before any read.
  PERFORM pg_advisory_xact_lock(794212345);
  v_at := clock_timestamp();

  IF v_username = '' OR v_username !~ '^[a-z0-9_]{3,30}$' THEN
    RAISE EXCEPTION 'AUTH_HANDLE_REQUIRED' USING ERRCODE = '23514';
  END IF;

  IF v_username = ANY(ARRAY[
    'admin','administrator','administrador','root','staff','editor','mod',
    'moderador','project-nox','projectnox','nox','sistema','system',
    'suporte','support','ajuda','help','api','auth','login','cadastrar',
    'entrar','sair','recuperar','redefinir','scans','scan','catalogo',
    'ranking','loja','shop','me','u','obra','ler','media','termos',
    'privacidade','sobre'
  ]) THEN
    RAISE EXCEPTION 'AUTH_HANDLE_RESERVED' USING ERRCODE = '23514';
  END IF;

  IF EXISTS (SELECT 1 FROM public.members WHERE lower(username) = v_username) THEN
    RAISE EXCEPTION 'AUTH_HANDLE_TAKEN' USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.member_username_history
     WHERE old_username = v_username
       AND reserved_until > v_at
       AND reclaimed_at IS NULL
       AND superseded_at IS NULL
  ) THEN
    RAISE EXCEPTION 'AUTH_HANDLE_RESERVED_WINDOW' USING ERRCODE = '23505';
  END IF;

  IF v_display_name = '' THEN v_display_name := 'Leitor Nox'; END IF;

  INSERT INTO public.members(id, username, display_name)
  VALUES (new.id, v_username, v_display_name)
  ON CONFLICT (id) DO UPDATE SET
    display_name = EXCLUDED.display_name;

  INSERT INTO public.access_roles(user_id) VALUES (new.id)
  ON CONFLICT (user_id) DO NOTHING;
  RETURN new;
END;
$$;

COMMIT;
