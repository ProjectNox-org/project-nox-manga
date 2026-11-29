-- Ensure every public table created in 2026-11-28 migrations has RLS enabled (default-deny for anon/authenticated).
BEGIN;

ALTER TABLE public.achievement_dedup_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.achievement_owner_cleanup_bak_20261128 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.achievement_unlock_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.achievement_user_resets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_chapter_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chapter_publication_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chapter_views_dedup_bak_20261128 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hero_discovery_selection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_achievement_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reading_sync_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reading_time_sessions ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t text;
  app_tables text[] := ARRAY[
    'achievement_unlock_events',
    'achievement_user_resets',
    'admin_chapter_actions',
    'chapter_publication_blocks',
    'hero_discovery_selection',
    'member_achievement_activities',
    'reading_sync_events',
    'reading_time_sessions'
  ];
BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    FOREACH t IN ARRAY app_tables LOOP
      EXECUTE format('DROP POLICY IF EXISTS nox_app_all ON public.%I', t);
      EXECUTE format('CREATE POLICY nox_app_all ON public.%I FOR ALL TO nox_app USING (true) WITH CHECK (true)', t);
    END LOOP;
  END IF;
END $$;

COMMIT;
