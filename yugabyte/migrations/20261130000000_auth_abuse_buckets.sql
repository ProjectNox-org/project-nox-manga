-- Persistent abuse counters for account-security actions.
--
-- One row per (scope, subject, fixed window). The value is only ever bumped by
-- the atomic ensure-then-update pair used by src/lib/server/auth-abuse-limit.ts,
-- so concurrent instances share the same counter instead of per-process memory.
--
-- Privacy: subject_hash is an HMAC-SHA256 hex digest. Raw IP addresses and
-- e-mail addresses are never stored in this table.
--
-- Compatible with PostgreSQL and YugabyteDB YSQL: only CREATE TABLE / CREATE
-- INDEX IF NOT EXISTS and ON CONFLICT DO NOTHING are used.

CREATE TABLE IF NOT EXISTS public.auth_abuse_buckets (
  scope text NOT NULL,
  subject_hash text NOT NULL,
  window_start timestamptz NOT NULL,
  hits integer NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, subject_hash, window_start)
);

-- Bounded cleanup scans: rows older than a few windows are disposable.
CREATE INDEX IF NOT EXISTS auth_abuse_buckets_window_idx
  ON public.auth_abuse_buckets (window_start);
