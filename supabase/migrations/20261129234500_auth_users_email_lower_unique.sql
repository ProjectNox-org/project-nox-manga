BEGIN;
-- Case-insensitive uniqueness for login e-mails.
--
-- Prerequisites:
--   * Run as a role that owns auth.users (on Supabase: postgres/supabase_admin).
--     auth.users belongs to supabase_auth_admin, so a plain application role cannot
--     create this index; the migration must be applied by the project owner role.
--   * Target Postgres >= 12 (expression indexes, pg_index.indnkeyatts). Verified on 18.
--
-- Additive only: no row is inserted, updated, deleted or normalized. Existing
-- addresses keep their original casing; only new writes are compared lower(email).
--
-- Fail-closed, twice:
--   1. If case-insensitive duplicates already exist, the migration aborts reporting
--      only how many groups and rows collide -- never an address (PII minimisation).
--   2. If an index named auth_users_email_lower_uidx already exists, it is verified
--      (right table, unique, valid/ready, not partial, single key, expression exactly
--      lower(email), NULLS DISTINCT). A wrong, invalid or non-unique index aborts the
--      migration instead of being trusted or replaced; the migration never drops or
--      rewrites anything. The same verification runs again after CREATE (which is a
--      no-op with IF NOT EXISTS), so a concurrently created bad index cannot pass.
--
-- Lock cost: plain build inside the migration transaction takes a SHARE lock and
-- blocks writes to auth.users while scanning. On a large table build it first,
-- outside a transaction:
--   CREATE UNIQUE INDEX CONCURRENTLY auth_users_email_lower_uidx ON auth.users (lower(email));
-- IF NOT EXISTS then makes this step a no-op, and the verification accepts the
-- concurrently built index if it is valid.
DO $$
DECLARE
  conflict_groups bigint;
  conflict_rows bigint;
  idx regclass;
  idx_unique boolean;
  idx_valid boolean;
  idx_partial boolean;
  idx_on_target boolean;
  idx_keys integer;
  idx_expr text;
  idx_nulls_not_distinct boolean;
  problem text;
  pass integer;
BEGIN
  SELECT count(*), coalesce(sum(n), 0)
    INTO conflict_groups, conflict_rows
    FROM (
      SELECT lower(email) AS normalized, count(*) AS n
        FROM auth.users
       WHERE email IS NOT NULL
       GROUP BY 1
      HAVING count(*) > 1
    ) duplicates;
  IF conflict_groups > 0 THEN
    RAISE EXCEPTION 'auth.users e-mail uniqueness blocked: % case-insensitive duplicate group(s) over % row(s). Resolve them manually before applying; addresses are intentionally not printed.', conflict_groups, conflict_rows;
  END IF;

  FOR pass IN 1..2 LOOP
    problem := NULL;
    idx := to_regclass('auth.auth_users_email_lower_uidx');
    IF idx IS NOT NULL THEN
      SELECT i.indisunique,
             (i.indisvalid AND i.indisready),
             (i.indpred IS NOT NULL),
             (i.indrelid = 'auth.users'::regclass),
             i.indnkeyatts,
             pg_get_expr(i.indexprs, i.indrelid),
             coalesce((to_jsonb(i) ->> 'indnullsnotdistinct')::boolean, false)
        INTO idx_unique, idx_valid, idx_partial, idx_on_target, idx_keys, idx_expr, idx_nulls_not_distinct
        FROM pg_index i
       WHERE i.indexrelid = idx;

      IF NOT coalesce(idx_on_target, false) THEN
        problem := 'it is not on auth.users';
      ELSIF NOT coalesce(idx_unique, false) THEN
        problem := 'it is not unique';
      ELSIF NOT coalesce(idx_valid, false) THEN
        problem := 'it is invalid or not ready';
      ELSIF coalesce(idx_partial, false) THEN
        problem := 'it is partial';
      ELSIF coalesce(idx_keys, 0) <> 1 OR idx_expr IS NULL THEN
        problem := 'it is not a single expression key';
      ELSIF regexp_replace(lower(idx_expr), '\s+', '', 'g') !~ '^lower\(\(*email\)*(::[a-z_ ]+)?\)$' THEN
        problem := 'its expression is not lower(email)';
      ELSIF idx_nulls_not_distinct THEN
        problem := 'it uses NULLS NOT DISTINCT (would forbid several NULL e-mails)';
      END IF;

      IF problem IS NOT NULL THEN
        RAISE EXCEPTION 'auth.users e-mail uniqueness blocked: existing index auth.auth_users_email_lower_uidx cannot be trusted (%); refusing to replace or drop it, fix it deliberately', problem;
      END IF;
    ELSIF pass = 2 THEN
      RAISE EXCEPTION 'auth.users e-mail uniqueness blocked: index auth.auth_users_email_lower_uidx was not created';
    END IF;

    IF pass = 1 THEN
      EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS auth_users_email_lower_uidx ON auth.users (lower(email))';
    END IF;
  END LOOP;
END $$;
COMMIT;
