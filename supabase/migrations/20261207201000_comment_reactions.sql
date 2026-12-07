-- N26: Multi-emoji comment reactions with idempotent backfill from comment_likes.
-- Reversible: see rollback instructions at the bottom of this file.

CREATE TABLE IF NOT EXISTS public.comment_reactions (
  comment_id uuid NOT NULL REFERENCES public.comments(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
  emoji text NOT NULL CHECK (char_length(emoji) BETWEEN 1 AND 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (comment_id, user_id, emoji)
);

CREATE INDEX IF NOT EXISTS idx_comment_reactions_comment_id
  ON public.comment_reactions (comment_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     AND to_regprocedure('auth.uid()') IS NOT NULL THEN
    ALTER TABLE public.comment_reactions ENABLE ROW LEVEL SECURITY;

    REVOKE ALL ON public.comment_reactions FROM anon, authenticated;
    GRANT SELECT ON public.comment_reactions TO anon, authenticated;
    GRANT INSERT, DELETE ON public.comment_reactions TO authenticated;

    DROP POLICY IF EXISTS comment_reactions_select ON public.comment_reactions;
    CREATE POLICY comment_reactions_select ON public.comment_reactions
      FOR SELECT TO anon, authenticated
      USING (EXISTS (SELECT 1 FROM public.comments c WHERE c.id = comment_id));

    DROP POLICY IF EXISTS comment_reactions_insert ON public.comment_reactions;
    CREATE POLICY comment_reactions_insert ON public.comment_reactions
      FOR INSERT TO authenticated
      WITH CHECK (user_id = auth.uid());

    DROP POLICY IF EXISTS comment_reactions_delete ON public.comment_reactions;
    CREATE POLICY comment_reactions_delete ON public.comment_reactions
      FOR DELETE TO authenticated
      USING (user_id = auth.uid());
  ELSE
    ALTER TABLE public.comment_reactions DISABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS comment_reactions_delete ON public.comment_reactions;
    DROP POLICY IF EXISTS comment_reactions_insert ON public.comment_reactions;
    DROP POLICY IF EXISTS comment_reactions_select ON public.comment_reactions;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.comment_reactions TO nox_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_importer') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.comment_reactions TO nox_importer;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_readonly') THEN
    GRANT SELECT ON public.comment_reactions TO nox_readonly;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_worker') THEN
    GRANT SELECT ON public.comment_reactions TO nox_worker;
  END IF;
END
$$;

-- Idempotent backfill of legacy heart likes into comment_reactions as '❤️'.
INSERT INTO public.comment_reactions (comment_id, user_id, emoji, created_at)
SELECT cl.comment_id, cl.user_id, '❤️', now()
FROM public.comment_likes cl
JOIN public.comments c ON c.id = cl.comment_id
JOIN public.members m ON m.id = cl.user_id
ON CONFLICT (comment_id, user_id, emoji) DO NOTHING;

-- Rollback (down) SQL:
-- DROP POLICY IF EXISTS comment_reactions_delete ON public.comment_reactions;
-- DROP POLICY IF EXISTS comment_reactions_insert ON public.comment_reactions;
-- DROP POLICY IF EXISTS comment_reactions_select ON public.comment_reactions;
-- DROP INDEX IF EXISTS public.idx_comment_reactions_comment_id;
-- DROP TABLE IF EXISTS public.comment_reactions;
