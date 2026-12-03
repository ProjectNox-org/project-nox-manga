-- Wave 5 E2E Discovery Fix: grant missing DML privileges to runtime role `nox_app`
-- on 5 scan_* tables that previously only granted SELECT.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.scan_notification_dedupe TO nox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.scan_message_mentions_ysql TO nox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.scan_channel_read_states_ysql TO nox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.scan_chapter_notes TO nox_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.scan_chapter_note_events TO nox_app;
  END IF;
END
$$;
