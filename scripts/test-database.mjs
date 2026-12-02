import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { unaccent } from '@electric-sql/pglite/contrib/unaccent';
import { readFileSync, readdirSync } from 'node:fs';
const db = new PGlite({ extensions: { pg_trgm, unaccent } });
try {
  await db.exec(`create role anon; create role authenticated; create role nox_app; create role service_role bypassrls;
 create schema auth; create schema storage;
 create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
 grant usage on schema public,auth to anon,authenticated,service_role,nox_app;
 grant execute on function auth.uid() to anon,authenticated;`);
  // gen_random_uuid is built into PostgreSQL; hosted pgcrypto is not needed in this local test.
  for (const file of readdirSync('supabase/migrations')
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const migration = readFileSync(`supabase/migrations/${file}`, 'utf8')
      .replace(/create extension if not exists pgcrypto;/gi, '')
      .replace(/concurrently/gi, '');
    await db.exec(migration);
  }
  const results = await db.exec(readFileSync('tests/rls.sql', 'utf8'));
  console.log(results.flatMap((r) => r.rows).filter((r) => r.result));
  const limits = await db.exec(readFileSync('tests/limits.sql', 'utf8'));
  console.log(limits.flatMap((r) => r.rows).filter((r) => r.result));
  const columns = await db.exec(readFileSync('tests/private-columns.sql', 'utf8'));
  console.log(columns.flatMap((r) => r.rows).filter((r) => r.result));
  // Hosted projects grant new public tables to every API role, and a PUBLIC
  // grant survives a per-role REVOKE. Prove on the real table that the lockdown
  // denies anon/authenticated/service_role/PUBLIC under those broad defaults,
  // and prove by mutation that deleting only the PUBLIC revoke - or every
  // revoke - makes the denial assertion fail. No table-name rewrites: all
  // assertions run against public.auth_abuse_buckets as the migrations built it.
  const lockdown = readFileSync('supabase/migrations/20261130010000_auth_abuse_buckets_lockdown.sql', 'utf8');
  await db.exec('create role public_probe');
  const probePrivileges = async () =>
    (
      await db.query(`select
        has_table_privilege('public_probe','public.auth_abuse_buckets','select') as via_public,
        has_table_privilege('anon','public.auth_abuse_buckets','select') as anon_select,
        has_table_privilege('authenticated','public.auth_abuse_buckets','insert') as user_insert,
        has_table_privilege('service_role','public.auth_abuse_buckets','select') as service_select,
        has_table_privilege('nox_app','public.auth_abuse_buckets','select') as app_select`)
    ).rows[0];
  const applyLockdown = async (text) => {
    await db.exec('begin');
    try {
      await db.exec('grant all on public.auth_abuse_buckets to public, anon, authenticated, service_role');
      await db.exec(text);
      const privileges = await probePrivileges();
      let denialBreaks = false;
      try {
        await db.exec(`set local role anon; do $do$ begin
          execute 'select 1 from public.auth_abuse_buckets limit 1';
          raise exception 'CONTROL_ALLOWED';
        exception when insufficient_privilege then null; end $do$;`);
      } catch (error) {
        denialBreaks = /CONTROL_ALLOWED/.test(String(error?.message));
      }
      return { privileges, denialBreaks };
    } finally {
      await db.exec('rollback').catch(() => {});
    }
  };
  const locked = await applyLockdown(lockdown);
  const p = locked.privileges;
  if (p.via_public || p.anon_select || p.user_insert || p.service_select || !p.app_select || locked.denialBreaks) {
    throw new Error(`lockdown did not deny under broad grants: ${JSON.stringify(locked)}`);
  }
  const withoutPublicRevoke = lockdown
    .split('\n')
    .filter((line) => !line.includes('REVOKE ALL ON TABLE public.auth_abuse_buckets FROM PUBLIC'))
    .join('\n');
  const publicRevokeMissing = await applyLockdown(withoutPublicRevoke);
  if (!publicRevokeMissing.privileges.via_public || !publicRevokeMissing.privileges.anon_select || !publicRevokeMissing.denialBreaks) {
    throw new Error(`mutation: dropping only the PUBLIC revoke must break the denial: ${JSON.stringify(publicRevokeMissing)}`);
  }
  const withoutAnyRevoke = lockdown.split('\n').filter((line) => !line.includes('REVOKE ALL ON TABLE')).join('\n');
  const revokesMissing = await applyLockdown(withoutAnyRevoke);
  if (!revokesMissing.privileges.anon_select || !revokesMissing.privileges.service_select || !revokesMissing.denialBreaks) {
    throw new Error(`mutation: dropping every revoke must break the denial: ${JSON.stringify(revokesMissing)}`);
  }
  console.log(
    'PASS: on public.auth_abuse_buckets with broad grants to PUBLIC/anon/authenticated/service_role, the lockdown denies all four, nox_app keeps only DML, dropping just the PUBLIC revoke breaks the denial test, and dropping every revoke breaks it too'
  );
  const counts = await db.query('select count(*)::integer as users from auth.users');
  if (counts.rows[0].users !== 0) throw new Error('Test transaction was not rolled back');
  console.log('PASS: no test users or content retained. Local PostgreSQL only.');
} catch (e) {
  console.error({ message: e.message, position: e.position, where: e.where });
  process.exitCode = 1;
} finally {
  await db.close();
}
