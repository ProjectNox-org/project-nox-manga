-- M20: report priority, staff conversation (public replies + internal notes) and private attachments.
-- Additive only: nullable/defaulted columns and new tables; no rewrite of existing rows.

ALTER TABLE public.reports ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'NORMAL';
DO $$ BEGIN
  ALTER TABLE public.reports ADD CONSTRAINT reports_priority_check CHECK (priority IN ('BAIXA', 'NORMAL', 'ALTA', 'URGENTE'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.report_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES public.reports(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES public.members(id),
  visibility text NOT NULL CHECK (visibility IN ('PUBLIC', 'INTERNAL')),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  deleted_by uuid REFERENCES public.members(id)
);
CREATE INDEX IF NOT EXISTS report_messages_report_idx ON public.report_messages(report_id, created_at);

CREATE TABLE IF NOT EXISTS public.report_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid NOT NULL REFERENCES public.reports(id) ON DELETE CASCADE,
  uploaded_by uuid NOT NULL REFERENCES public.members(id),
  original_filename text NOT NULL CHECK (char_length(original_filename) BETWEEN 1 AND 255),
  mime_type text NOT NULL,
  size bigint NOT NULL CHECK (size > 0),
  checksum text NOT NULL,
  storage_reference text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  deleted_by uuid REFERENCES public.members(id)
);
CREATE INDEX IF NOT EXISTS report_attachments_report_idx ON public.report_attachments(report_id, created_at);

-- Staff-only data: read and written by the server connection; no PostgREST policy on purpose.
ALTER TABLE public.report_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_attachments ENABLE ROW LEVEL SECURITY;

-- Production has no default privileges: the app role needs explicit grants and an RLS policy (same pattern as account_email_outbox).
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.report_messages, public.report_attachments TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.report_messages';
    EXECUTE 'CREATE POLICY nox_app_all ON public.report_messages FOR ALL TO nox_app USING (true) WITH CHECK (true)';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.report_attachments';
    EXECUTE 'CREATE POLICY nox_app_all ON public.report_attachments FOR ALL TO nox_app USING (true) WITH CHECK (true)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_readonly') THEN
    EXECUTE 'GRANT SELECT ON TABLE public.report_messages, public.report_attachments TO nox_readonly';
  END IF;
END $do$;
