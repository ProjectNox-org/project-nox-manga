import { beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string, params: unknown[] = []) => {
    const r = await db.query(sql, params as any[]);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  },
  withYugabyteLkg: async (_k: string, fn: () => Promise<any>) => fn(),
  withYugabyteReadSession: async (env: any, fn: (e: any) => Promise<any>) => fn(env),
  invalidateYugabyteLkgPrefix: vi.fn()
}));

import { actions } from '../src/routes/scan/+page.server';

const SCAN = '5e000000-0000-4000-8000-000000000001';
const WORK = '5e000000-0000-4000-8000-0000000000a1';
const CHAPTER = '5e000000-0000-4000-8000-0000000000d1';
const OWNER = '5e000000-0000-4000-8000-000000000002';
const OUTSIDER = '5e000000-0000-4000-8000-000000000003';
const POST = '5e000000-0000-4000-8000-0000000000e1';

const call = (name: 'publishChapter' | 'saveWorkWorkflowOverride' | 'reactMuralPost', userId: string, fields: Record<string, string>) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const request = new Request('https://x/scan', { method: 'POST', body });
  return (actions[name] as any)({ request, locals: { user: { id: userId }, role: 'USER' }, platform: {} });
};
const published = async () =>
  (await db.query<any>(`SELECT published_at IS NOT NULL AS p FROM chapters WHERE id = $1`, [CHAPTER])).rows[0].p;

beforeAll(async () => {
  await db.exec(`
    CREATE TABLE chapters (id uuid PRIMARY KEY, published_at timestamptz);
    CREATE TABLE scan_members (scan_id uuid, user_id uuid, role text, hidden_by_admin boolean);
    CREATE TABLE scan_production_chapters (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scan_id uuid, target_chapter_id uuid, status text, updated_at timestamptz);
    CREATE TABLE scan_chapter_qc_issues (chapter_id uuid, status text);
    CREATE TABLE work_scans (scan_id uuid, work_id uuid);
    CREATE TABLE scan_work_workflow_overrides (scan_id uuid, work_id uuid, template text, custom_stages jsonb, updated_at timestamptz, UNIQUE (scan_id, work_id));
    CREATE TABLE scan_mural_posts (id uuid PRIMARY KEY, scan_id uuid);
    CREATE TABLE scan_mural_comments (id uuid PRIMARY KEY, scan_id uuid);
    CREATE TABLE scan_mural_reactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scan_id uuid, post_id uuid, comment_id uuid, user_id uuid, emoji text);
    INSERT INTO scan_mural_posts VALUES ('${POST}', '${SCAN}');
    INSERT INTO chapters VALUES ('${CHAPTER}', NULL);
    INSERT INTO scan_members VALUES ('${SCAN}', '${OWNER}', 'OWNER', false);
    INSERT INTO scan_production_chapters (scan_id, target_chapter_id, status) VALUES ('${SCAN}', '${CHAPTER}', 'QC');
    INSERT INTO work_scans VALUES ('${SCAN}', '${WORK}');
  `);
});

describe('scan actions authorize the object before writing (B-056)', () => {
  it('publishChapter: a non-member cannot publish; the owner can', async () => {
    expect((await call('publishChapter', OUTSIDER, { chapterId: CHAPTER })).status).toBe(404);
    expect(await published()).toBe(false);
    expect(await call('publishChapter', OWNER, { chapterId: CHAPTER })).toMatchObject({ success: true });
    expect(await published()).toBe(true);
  });

  it('saveWorkWorkflowOverride: a non-member cannot write; the owner can', async () => {
    const fields = { scan_id: SCAN, work_id: WORK, template: 'MANHWA' };
    expect((await call('saveWorkWorkflowOverride', OUTSIDER, fields)).status).toBe(403);
    expect((await db.query(`SELECT 1 FROM scan_work_workflow_overrides`)).rows).toHaveLength(0);
    expect(await call('saveWorkWorkflowOverride', OWNER, fields)).toMatchObject({ success: true });
    expect((await db.query(`SELECT 1 FROM scan_work_workflow_overrides`)).rows).toHaveLength(1);
  });

  it('reactMuralPost: a non-member cannot react to the scan mural; a member can', async () => {
    const fields = { scan_id: SCAN, post_id: POST, emoji: '🔥' };
    expect((await call('reactMuralPost', OUTSIDER, fields)).status).toBe(403);
    expect((await db.query(`SELECT 1 FROM scan_mural_reactions`)).rows).toHaveLength(0);
    expect(await call('reactMuralPost', OWNER, fields)).toMatchObject({ success: true });
    expect((await db.query(`SELECT 1 FROM scan_mural_reactions`)).rows).toHaveLength(1);
  });
});
