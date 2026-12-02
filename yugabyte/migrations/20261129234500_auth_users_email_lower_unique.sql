BEGIN;
-- Parity with supabase/migrations/20261129234500_auth_users_email_lower_unique.sql.
-- Case-insensitive uniqueness for login e-mails (auth.users is the YSQL auth schema).
--
-- Prerequisites:
--   * Run as a role that owns auth.users; index DDL on another role's table fails.
--   * Target YSQL must support expression indexes and the pg_index/pg_get_expr
--     catalog functions this verification reads. Failure to read the catalog aborts
--     the migration (fail-closed); "could not verify" is never treated as success.
--   * Documented fallback, only after confirming support on the real target --
--     a STORED generated column (requires the same ownership, rewrites no data):
--         ALTER TABLE auth.users ADD COLUMN email_lower text
--           GENERATED ALWAYS AS (lower(email)) STORED;
--         CREATE UNIQUE INDEX auth_users_email_lower_uidx ON auth.users (email_lower);
--     The verification below intentionally rejects such a column-based index because
--     its expression is not lower(email); adapt the check with the fallback, do not
--     weaken it blindly.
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
-- Lock cost: plain build inside the migration transaction blocks writes to
-- auth.users while scanning; build concurrently beforehand on large tables.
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
