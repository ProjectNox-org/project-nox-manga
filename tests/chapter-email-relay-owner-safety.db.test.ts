// Owner/role safety for the chapter relay migration.
//
// Roles are CLUSTER-global, so this suite MUST run against a dedicated fresh
// cluster (never the main relay cluster): it pre-creates unsafe roles/owners to
// prove the migration aborts fail-closed and never alters what it found.
//
//   CHAPTER_EMAIL_OWNER_TEST_DATABASE_URL=postgres://... \
//     npx vitest run tests/chapter-email-relay-owner-safety.db.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DATABASE_URL = process.env.CHAPTER_EMAIL_OWNER_TEST_DATABASE_URL || '';
const suite = DATABASE_URL ? describe : describe.skip;

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const migration = (name: string) =>
  fileURLToPath(new URL(`../supabase/migrations/${name}`, import.meta.url));

const PRE = fixture('chapter-email-schema-pre.sql');
const HISTORICAL_EMAIL = migration('20260912030000_notification_email_trigger_and_chapter_pub.sql');
const RELAY = migration('20261201090000_chapter_email_relay.sql');
const U1 = '11111111-1111-4111-8111-111111111111';
const RELAY_ROLE = 'notification_email_relay';
const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;

let client: pg.Client;
const applyRelay = () => client.query(readFileSync(RELAY, 'utf8'));

const revokeAllRelations = async () => {
  const members = await client.query(
    `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
      WHERE m.roleid = '${RELAY_ROLE}'::regrole`);
  for (const row of members.rows) {
    await client.query(`REVOKE ${quote(RELAY_ROLE)} FROM ${quote(row.rolname)}`);
  }
  const memberships = await client.query(
    `SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
      WHERE m.member = '${RELAY_ROLE}'::regrole`);
  for (const row of memberships.rows) {
    await client.query(`REVOKE ${quote(row.rolname)} FROM ${quote(RELAY_ROLE)}`);
  }
};

const makeRelaySafe = async () => {
  await client.query(
    `ALTER ROLE ${quote(RELAY_ROLE)} NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION`);
  await revokeAllRelations();
};

beforeAll(async () => {
  client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  await client.query(readFileSync(PRE, 'utf8'));
  await client.query(readFileSync(HISTORICAL_EMAIL, 'utf8'));
  await client.query(`DO $do$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${RELAY_ROLE}') THEN
      CREATE ROLE ${RELAY_ROLE} NOLOGIN NOINHERIT;
    END IF;
  END $do$`);
});

afterAll(async () => {
  await client?.end();
});

beforeEach(async () => {
  await makeRelaySafe();
  await client.query(`ALTER TABLE public.notifications OWNER TO postgres`);
  await client.query(`REVOKE postgres FROM nox_app`);
  await client.query(`REVOKE CREATE ON SCHEMA public FROM nox_app`);
});

suite('relay owner role safety on a dedicated PostgreSQL', () => {
  it('aborts on a pre-existing LOGIN role and leaves it untouched', async () => {
    await client.query(`ALTER ROLE ${quote(RELAY_ROLE)} LOGIN`);
    await expect(applyRelay()).rejects.toThrow(/RELAY_OWNER_ROLE_UNSAFE/);
    expect((await client.query(
      `SELECT rolcanlogin FROM pg_roles WHERE rolname = $1`, [RELAY_ROLE]
    )).rows[0].rolcanlogin).toBe(true);
  });

  it('aborts on BYPASSRLS/SUPERUSER attributes and leaves them untouched', async () => {
    await client.query(`ALTER ROLE ${quote(RELAY_ROLE)} BYPASSRLS`);
    await expect(applyRelay()).rejects.toThrow(/RELAY_OWNER_ROLE_UNSAFE/);
    expect((await client.query(
      `SELECT rolbypassrls FROM pg_roles WHERE rolname = $1`, [RELAY_ROLE]
    )).rows[0].rolbypassrls).toBe(true);
  });

  it('aborts when a member can SET ROLE to the relay', async () => {
    await client.query(`DO $do$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'relay_member_probe') THEN
        CREATE ROLE relay_member_probe NOLOGIN;
      END IF;
    END $do$`);
    await client.query(`GRANT ${quote(RELAY_ROLE)} TO relay_member_probe`);
    try {
      await expect(applyRelay()).rejects.toThrow(/RELAY_OWNER_ROLE_HAS_MEMBERS/);
      expect((await client.query(
        `SELECT count(*)::int c FROM pg_auth_members WHERE roleid = '${RELAY_ROLE}'::regrole`
      )).rows[0].c).toBe(1);
    } finally {
      await client.query(`REVOKE ${quote(RELAY_ROLE)} FROM relay_member_probe`);
    }
  });

  it('aborts when the relay inherits another role', async () => {
    await client.query(`DO $do$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'relay_base_probe') THEN
        CREATE ROLE relay_base_probe NOLOGIN;
      END IF;
    END $do$`);
    await client.query(`GRANT relay_base_probe TO ${quote(RELAY_ROLE)}`);
    try {
      await expect(applyRelay()).rejects.toThrow(/RELAY_OWNER_ROLE_HAS_MEMBERSHIPS/);
      expect((await client.query(
        `SELECT count(*)::int c FROM pg_auth_members WHERE member = '${RELAY_ROLE}'::regrole`
      )).rows[0].c).toBe(1);
    } finally {
      await client.query(`REVOKE relay_base_probe FROM ${quote(RELAY_ROLE)}`);
    }
  });

  it('succeeds on a safe pre-existing role without adding memberships or attributes', async () => {
    await applyRelay();
    expect((await client.query(
      `SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
         FROM pg_roles WHERE rolname = $1`, [RELAY_ROLE]
    )).rows[0]).toMatchObject({
      rolcanlogin: false, rolsuper: false, rolbypassrls: false,
      rolcreaterole: false, rolcreatedb: false, rolreplication: false
    });
    expect((await client.query(
      `SELECT count(*)::int c FROM pg_auth_members
        WHERE roleid = '${RELAY_ROLE}'::regrole OR member = '${RELAY_ROLE}'::regrole`
    )).rows[0].c).toBe(0);
    expect((await client.query(
      `SELECT r.rolname FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.oid = 'public.enqueue_pending_chapter_emails_ysql(integer)'::regprocedure`
    )).rows[0].rolname).toBe(RELAY_ROLE);
  });

  it('aborts when the notifications owner is an app role and the guard fails closed', async () => {
    await applyRelay(); // install schema + guard first
    await client.query(`GRANT CREATE ON SCHEMA public TO nox_app`);
    await client.query(`ALTER TABLE public.notifications OWNER TO nox_app`);
    try {
      await expect(applyRelay()).rejects.toThrow(/NOTIFICATION_TABLE_OWNED_BY_APP_ROLE/);
      expect((await client.query(
        `SELECT r.rolname FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
          WHERE c.oid = 'public.notifications'::regclass`
      )).rows[0].rolname).toBe('nox_app');

      const id = (await client.query(
        `INSERT INTO public.notifications (user_id, kind, type, title, body, href, dedupe_key, priority)
         VALUES ($1, 'system', 'NEW_CHAPTER', 'T', 'B', '/notificacoes', 'owner-app', 'NORMAL')
         RETURNING id`, [U1]
      )).rows[0].id;
      const url = new URL(DATABASE_URL);
      url.username = 'nox_app';
      url.password = 'nox_app_local';
      const app = new pg.Client({ connectionString: url.toString() });
      await app.connect();
      try {
        await app.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [U1]);
        await expect(app.query(
          `UPDATE public.notifications SET email_state = 'QUEUED' WHERE id = $1`, [id]
        )).rejects.toThrow(/NOTIFICATION_EMAIL_STATE_PROTECTED/);
      } finally {
        await app.end();
      }
    } finally {
      await client.query(`ALTER TABLE public.notifications OWNER TO postgres`);
      await client.query(`REVOKE CREATE ON SCHEMA public FROM nox_app`);
    }
  });

  it('aborts when nox_app can assume the relay role', async () => {
    await client.query(`GRANT ${quote(RELAY_ROLE)} TO nox_app`);
    try {
      // Any member can assume the identity, so the member check fires first.
      await expect(applyRelay()).rejects.toThrow(/RELAY_OWNER_ROLE_HAS_MEMBERS|APP_ROLE_CAN_ASSUME_TRUSTED_ROLE/);
      expect((await client.query(
        `SELECT pg_has_role('nox_app', '${RELAY_ROLE}'::regrole, 'MEMBER') AS m`
      )).rows[0].m).toBe(true);
    } finally {
      await client.query(`REVOKE ${quote(RELAY_ROLE)} FROM nox_app`);
    }
  });

  it('aborts when nox_app can assume the table owner', async () => {
    await client.query(`GRANT postgres TO nox_app`);
    try {
      await expect(applyRelay()).rejects.toThrow(/APP_ROLE_CAN_ASSUME_TRUSTED_ROLE/);
      expect((await client.query(
        `SELECT pg_has_role('nox_app', 'postgres', 'MEMBER') AS m`
      )).rows[0].m).toBe(true);
    } finally {
      await client.query(`REVOKE postgres FROM nox_app`);
    }
  });
});
