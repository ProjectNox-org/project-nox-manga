-- PG18 Seasons installation (B-034 / Points 02 & 03)
-- Creates public.seasons, public.season_resets, public.season_winners with explicit
-- nox_app grants (no Supabase auth.uid() policies), enforces at most one active season,
-- and seeds only the initial active Season 1 (6-month cycle) when seasons is empty.

CREATE TABLE IF NOT EXISTS public.seasons (
  id text PRIMARY KEY,
  name text NOT NULL,
  number integer NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  is_active boolean NOT NULL DEFAULT false,
  rules_text text NOT NULL DEFAULT 'Pontos de Temporada (season_xp) são zerados a cada ciclo semestral (6 meses). Seu XP Geral (lifetime_xp), saldo da Loja e cosméticos adquiridos são preservados.',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.season_resets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id text NOT NULL UNIQUE,
  admin_user_id uuid REFERENCES public.members(id) ON DELETE SET NULL,
  admin_email text,
  total_members_reset integer NOT NULL DEFAULT 0,
  total_season_xp_reset bigint NOT NULL DEFAULT 0,
  executed_at timestamptz NOT NULL DEFAULT now(),
  notes text
);

CREATE TABLE IF NOT EXISTS public.season_winners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id text NOT NULL,
  place integer NOT NULL,
  user_id uuid REFERENCES public.members(id) ON DELETE CASCADE,
  username text NOT NULL,
  display_name text NOT NULL,
  avatar_id text,
  avatar_crop text,
  avatar_frame_id text,
  name_color text,
  season_xp integer NOT NULL,
  final_level integer NOT NULL,
  equipped_title text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(season_id, place)
);

CREATE UNIQUE INDEX IF NOT EXISTS seasons_one_active_uq
  ON public.seasons (is_active) WHERE is_active = true;

CREATE UNIQUE INDEX IF NOT EXISTS season_resets_season_id_uq
  ON public.season_resets (season_id);

CREATE INDEX IF NOT EXISTS idx_members_season_xp ON public.members (season_xp DESC);
CREATE INDEX IF NOT EXISTS idx_members_lifetime_xp ON public.members (lifetime_xp DESC);

-- Backfill season_xp/lifetime_xp only if still unset and no reset ever occurred
UPDATE public.members
SET lifetime_xp = GREATEST(COALESCE(lifetime_xp, 0), COALESCE(xp, 0)),
    season_xp = GREATEST(COALESCE(season_xp, 0), COALESCE(xp, 0))
WHERE (lifetime_xp = 0 OR season_xp = 0)
  AND xp > 0
  AND NOT EXISTS (SELECT 1 FROM public.season_resets);

-- Seed Season 1 ONLY if public.seasons has zero rows (do not invent historical seasons)
INSERT INTO public.seasons (id, name, number, starts_at, ends_at, is_active, rules_text)
SELECT
  'season_1',
  'Temporada 1 — Despertar Cósmico',
  1,
  COALESCE((SELECT min(created_at) FROM public.xp_awards), now()),
  now() + interval '6 months',
  true,
  'Pontos de Temporada (season_xp) são zerados a cada ciclo semestral (6 meses). Seu XP Geral (lifetime_xp), saldo da Loja e cosméticos adquiridos são preservados.'
WHERE NOT EXISTS (SELECT 1 FROM public.seasons);

-- Ensure application role can read and write all season tables on PG18
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.seasons, public.season_winners, public.season_resets TO nox_app;
  END IF;
END $$;
