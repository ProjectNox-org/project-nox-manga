-- Old username -> new username mapping, used to keep /u/<old> links working.
create table if not exists public.member_username_history (
  old_username text primary key,
  user_id uuid not null references public.members(id) on delete cascade,
  changed_at timestamptz not null default now()
);

create index if not exists member_username_history_user_idx
  on public.member_username_history (user_id, changed_at desc);

alter table public.member_username_history enable row level security;

DO $do$ BEGIN
  IF to_regrole('nox_app') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.member_username_history TO nox_app;
    CREATE POLICY nox_app_all ON public.member_username_history FOR ALL TO nox_app USING (true) WITH CHECK (true);
  END IF;
EXCEPTION WHEN duplicate_object THEN NULL; END $do$;
