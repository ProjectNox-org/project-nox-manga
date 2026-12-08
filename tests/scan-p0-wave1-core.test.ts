import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import * as fflate from 'fflate';
import { encode as encodePng } from 'fast-png';
import jpeg from 'jpeg-js';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(async (_sql?: string, _params?: any[]): Promise<{ rows: any[]; rowCount: number }> => ({ rows: [], rowCount: 0 }))
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresReadSession: vi.fn(async (_env: any, fn: (env: any) => Promise<any>) => fn(_env))
}));

import { extractArchiveImages, validateStageDeliverable } from '../src/lib/server/archive-inspector';
import { isRealWebpMagic, transcodeImageToWebp } from '../src/lib/server/scan-chapter-publisher';
import {
  assembleChunkSession,
  buildVaultFileResponse,
  cleanupChunkSession,
  deleteVaultObject,
  initChunkUploadSession,
  readVaultBuffer,
  writeChunkPart,
  writeVaultBuffer
} from '../src/lib/server/private-vault';
import { getQcChapterManifest } from '../src/lib/server/qc-reader-service';

function makeTestPngBytes(width = 2, height = 2): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 220;
    data[i + 1] = 80;
    data[i + 2] = 60;
    data[i + 3] = 255;
  }
  return encodePng({ width, height, data, channels: 4, depth: 8 });
}

function makeTestJpegBytes(width = 4, height = 4): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 40;
    data[i + 1] = 120;
    data[i + 2] = 240;
    data[i + 3] = 255;
  }
  const encoded = jpeg.encode({ data, width, height }, 90);
  return new Uint8Array(encoded.data.buffer, encoded.data.byteOffset, encoded.data.byteLength);
}

const migrationSql = readFileSync(
  resolve('yugabyte/migrations/20261202190000_scan_p0_supremo_core.sql'),
  'utf8'
);

async function bootstrapSchema(db: PGlite) {
  await db.exec(`
    CREATE TABLE public.scans (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL
    );

    CREATE TABLE public.works (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title text NOT NULL
    );

    CREATE TABLE public.members (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      username text,
      display_name text,
      email text
    );

    CREATE TABLE public.scan_positions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      name text NOT NULL,
      color text DEFAULT '#6366f1',
      is_active boolean DEFAULT true
    );

    CREATE TABLE public.scan_members (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      user_id uuid NOT NULL,
      role text NOT NULL DEFAULT 'MEMBER',
      hidden_by_admin boolean NOT NULL DEFAULT false,
      UNIQUE (scan_id, user_id)
    );

    CREATE TABLE public.scan_member_positions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      user_id uuid NOT NULL,
      position_id uuid NOT NULL,
      is_primary boolean DEFAULT false
    );

    CREATE TABLE public.scan_workflow_stages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      name text NOT NULL,
      slug text NOT NULL,
      order_index integer NOT NULL,
      display_order integer NOT NULL DEFAULT 1,
      required_position_name text,
      is_active boolean NOT NULL DEFAULT true,
      requires_output boolean NOT NULL DEFAULT true,
      dependencies text[] NOT NULL DEFAULT '{}'::text[],
      depends_on_stage_ids uuid[] NOT NULL DEFAULT '{}',
      allowed_position_ids uuid[] NOT NULL DEFAULT '{}'::uuid[]
    );

    CREATE TABLE public.scan_production_chapters (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      work_id uuid NOT NULL,
      chapter_number numeric NOT NULL,
      chapter_label text,
      chapter_title text,
      status text NOT NULL DEFAULT 'IN_PROGRESS',
      current_stage_slug text,
      target_chapter_id uuid,
      checklist_state jsonb DEFAULT '{}'::jsonb,
      updated_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.scan_chapter_stages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      production_chapter_id uuid NOT NULL,
      chapter_id uuid,
      stage_id uuid NOT NULL,
      status text NOT NULL DEFAULT 'BLOCKED',
      assigned_to uuid,
      previous_assigned_to uuid,
      notes text,
      rejection_reason text,
      return_to_stage_id uuid,
      completed_by uuid,
      deadline timestamptz,
      started_at timestamptz,
      completed_at timestamptz,
      availability_version integer NOT NULL DEFAULT 1,
      availability_reason text,
      notified_available boolean NOT NULL DEFAULT false,
      last_activity_at timestamptz DEFAULT now(),
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.scan_production_files (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      production_chapter_id uuid NOT NULL,
      stage_id uuid NOT NULL,
      stage_slug text,
      delivery_key text NOT NULL DEFAULT 'default',
      version integer NOT NULL DEFAULT 1,
      is_current boolean NOT NULL DEFAULT true,
      file_name text NOT NULL,
      input_files jsonb DEFAULT '[]'::jsonb,
      storage_backend text DEFAULT 'PRIVATE_VAULT',
      file_key text,
      status text DEFAULT 'COMPLETED',
      created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.scan_chapter_timeline (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      production_chapter_id uuid NOT NULL,
      stage_id uuid,
      stage_slug text,
      event_type text NOT NULL,
      user_id uuid,
      user_name text,
      details jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.scan_chapter_qc_issues (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      production_chapter_id uuid NOT NULL,
      is_resolved boolean NOT NULL DEFAULT false,
      created_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.scan_chapter_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      production_chapter_id uuid NOT NULL,
      content text,
      created_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.scan_notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      user_id uuid NOT NULL,
      type text NOT NULL DEFAULT 'SYSTEM',
      title text,
      body text,
      deep_link text,
      is_read boolean NOT NULL DEFAULT false,
      read_at timestamptz,
      created_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.scan_invites (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      code text NOT NULL UNIQUE,
      role text NOT NULL,
      position_id uuid,
      created_by uuid NOT NULL,
      expires_at timestamptz NOT NULL,
      status text DEFAULT 'PENDING',
      used_at timestamptz,
      revoked boolean NOT NULL DEFAULT false
    );

    CREATE TABLE public.scan_activity (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      user_id uuid,
      action text NOT NULL,
      details jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz DEFAULT now()
    );

    CREATE TABLE public.work_references (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      work_id uuid NOT NULL,
      title text NOT NULL,
      url text NOT NULL
    );

    CREATE TABLE public.scan_academy_tutorials (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      title text NOT NULL
    );

    CREATE TABLE public.scan_channels (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      name text NOT NULL
    );

    CREATE TABLE public.scan_tasks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      stage_id uuid,
      title text NOT NULL
    );
  `);

  await db.exec(migrationSql);
}

describe('Wave 1 Backend Core: Archive Inspector & WebP Publisher & Private Vault', () => {
  const vaultTempRoot = mkdtempSync(join(tmpdir(), 'nox-vault-test-'));
  const prevVaultEnv = process.env.NOX_PRIVATE_STORAGE_DIR;

  beforeEach(() => {
    process.env.NOX_PRIVATE_STORAGE_DIR = vaultTempRoot;
    mocks.executePostgresSql.mockReset();
    mocks.executePostgresSql.mockResolvedValue({ rows: [], rowCount: 0 });
  });

  afterAll(() => {
    if (prevVaultEnv === undefined) {
      delete process.env.NOX_PRIVATE_STORAGE_DIR;
    } else {
      process.env.NOX_PRIVATE_STORAGE_DIR = prevVaultEnv;
    }
    rmSync(vaultTempRoot, { recursive: true, force: true });
  });

  it('validates ZIP/CBZ archives, naturally orders pages 1,2,10 and rejects corrupt/executable/traversal/loose payloads', async () => {
    const png1 = makeTestPngBytes();
    const validZip = fflate.zipSync({
      '10.png': png1,
      '2.png': png1,
      '1.png': png1
    });

    const okZip = await validateStageDeliverable({
      stageSlug: 'raw',
      fileName: 'cap10.cbz',
      mimeType: 'application/zip',
      bytes: validZip
    });
    expect(okZip).toMatchObject({ ok: true, pageCount: 3, format: 'zip' });

    const extracted = await extractArchiveImages(validZip, 'cap10.cbz');
    expect(extracted.pages.map((p) => p.name)).toEqual(['1.png', '2.png', '10.png']);

    const loosePng = await validateStageDeliverable({
      stageSlug: 'typeset',
      fileName: '01.png',
      mimeType: 'image/png',
      bytes: png1
    });
    expect(loosePng).toMatchObject({ ok: false, code: 'LOOSE_IMAGE_NOT_ALLOWED' });

    const emptyFile = await validateStageDeliverable({
      stageSlug: 'raw',
      fileName: 'empty.zip',
      mimeType: 'application/zip',
      bytes: new Uint8Array(0)
    });
    expect(emptyFile).toMatchObject({ ok: false, code: 'EMPTY_FILE' });

    const corruptZip = await validateStageDeliverable({
      stageSlug: 'clean_redraw',
      fileName: 'corrupt.zip',
      mimeType: 'application/zip',
      bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xff, 0x00])
    });
    expect(corruptZip).toMatchObject({ ok: false, code: 'CORRUPT_ZIP_ARCHIVE' });

    const mzExec = await validateStageDeliverable({
      stageSlug: 'raw',
      fileName: 'payload.exe',
      mimeType: 'application/octet-stream',
      bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
    });
    expect(mzExec).toMatchObject({ ok: false, code: 'BLOCKED_EXECUTABLE_EXTENSION' });

    const disguisedElf = await validateStageDeliverable({
      stageSlug: 'raw',
      fileName: 'disguised.zip',
      mimeType: 'application/zip',
      bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01])
    });
    expect(disguisedElf).toMatchObject({ ok: false, code: 'EXECUTABLE_MAGIC_BYTES' });

    const traversalZip = fflate.zipSync({
      '../evil.png': png1
    });
    const traversalRes = await validateStageDeliverable({
      stageSlug: 'raw',
      fileName: 'traversal.zip',
      mimeType: 'application/zip',
      bytes: traversalZip
    });
    expect(traversalRes).toMatchObject({ ok: false, code: 'ARCHIVE_UNSAFE_PATH' });
  });

  it('validates translation documents (.txt, .md, .rtf, real .docx) and rejects invalid containers', async () => {
    const txtOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'script_cap_12.md',
      mimeType: 'text/markdown',
      bytes: new TextEncoder().encode('# Capítulo 12\n\nPágina 1:\n— Olá!')
    });
    expect(txtOk).toMatchObject({ ok: true, format: 'md' });

    const rtfOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'script.rtf',
      mimeType: 'application/rtf',
      bytes: new TextEncoder().encode('{\\rtf1\\ansi Olá mundo}')
    });
    expect(rtfOk).toMatchObject({ ok: true, format: 'rtf' });

    const docxZip = fflate.zipSync({
      'word/document.xml': new TextEncoder().encode('<w:document><w:body/></w:document>')
    });
    const docxOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'traducao.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: docxZip
    });
    expect(docxOk).toMatchObject({ ok: true, format: 'docx' });

    const fakeDocx = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'fake.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: new TextEncoder().encode('not really a zip container')
    });
    expect(fakeDocx).toMatchObject({ ok: false, code: 'INVALID_OFFICE_CONTAINER' });
  });

  it('transcodes real PNG and JPEG images into verified RIFF....WEBP magic bytes', async () => {
    const pngRes = await transcodeImageToWebp(makeTestPngBytes(4, 3));
    expect(isRealWebpMagic(pngRes.bytes)).toBe(true);
    expect(pngRes.width).toBe(4);
    expect(pngRes.height).toBe(3);

    const jpgRes = await transcodeImageToWebp(makeTestJpegBytes(6, 4));
    expect(isRealWebpMagic(jpgRes.bytes)).toBe(true);
    expect(jpgRes.width).toBe(6);
    expect(jpgRes.height).toBe(4);
  });

  it('writes/assembles PRIVATE_VAULT chunks, blocks traversal, and streams HTTP Range 206 with UTF-8 disposition', async () => {
    await expect(writeVaultBuffer('../escape.zip', new Uint8Array([1, 2]))).rejects.toThrow('INVALID_VAULT_KEY');

    const sessionId = 'test-session-01';
    await initChunkUploadSession(sessionId);
    await writeChunkPart(sessionId, 0, new TextEncoder().encode('HELLO-'));
    await writeChunkPart(sessionId, 1, new TextEncoder().encode('WORLD'));
    const assembled = await assembleChunkSession(sessionId, 2);
    expect(new TextDecoder().decode(assembled)).toBe('HELLO-WORLD');
    await cleanupChunkSession(sessionId);

    const saved = await writeVaultBuffer('scans/s1/cap-01/ação_v1.txt', assembled);
    expect(saved.byteSize).toBe(11);
    const readBack = await readVaultBuffer(saved.storageKey);
    expect(new TextDecoder().decode(readBack)).toBe('HELLO-WORLD');

    const rangeRes = await buildVaultFileResponse({
      storageKey: saved.storageKey,
      fileName: 'Capítulo 1 — Versão Final.txt',
      mimeType: 'text/plain; charset=utf-8',
      inline: true,
      rangeHeader: 'bytes=0-4'
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe('bytes 0-4/11');
    expect(rangeRes.headers.get('content-disposition')).toContain("filename*=UTF-8''");
    expect(await rangeRes.text()).toBe('HELLO');

    const badRange = await buildVaultFileResponse({
      storageKey: saved.storageKey,
      fileName: 'file.txt',
      mimeType: 'text/plain',
      inline: false,
      rangeHeader: 'bytes=999-1000'
    });
    expect(badRange.status).toBe(416);

    expect(await deleteVaultObject(saved.storageKey)).toBe(true);
  });

  it('enforces scan membership BEFORE returning cached QC manifests (prevents auth bypass)', async () => {
    const pngZip = fflate.zipSync({ '01.png': makeTestPngBytes() });
    const vaultEntry = await writeVaultBuffer('scans/s-auth/qc-test.zip', pngZip);
    const scanId = '11111111-1111-1111-1111-111111111111';
    const prodChapId = '22222222-2222-2222-2222-222222222222';
    const memberId = '33333333-3333-3333-3333-333333333333';
    const outsiderId = '44444444-4444-4444-4444-444444444444';

    mocks.executePostgresSql.mockImplementation(async (sql = '', params: any[] = []) => {
      if (sql.includes('FROM public.scan_production_chapters')) {
        return {
          rows: [{
            id: prodChapId,
            scan_id: scanId,
            work_id: '55555555-5555-5555-5555-555555555555',
            chapter_number: 42,
            chapter_label: '42',
            target_chapter_id: null,
            work_title: 'Obra Auth Guard'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM public.scan_members')) {
        const uid = params[1];
        if (uid === memberId) return { rows: [{ role: 'MEMBER' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM public.scan_production_files')) {
        return {
          rows: [{
            id: '66666666-6666-6666-6666-666666666666',
            stage_slug: 'typeset',
            workflow_stage_slug: 'typeset',
            file_name: 'cap42_typeset.zip',
            mime_type: 'application/zip',
            byte_size: vaultEntry.byteSize,
            provider: 'PRIVATE_VAULT',
            file_key: vaultEntry.storageKey
          }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const manifest = await getQcChapterManifest({ env: {} }, prodChapId, memberId, false);
    expect(manifest.totalPages).toBe(1);
    expect(manifest.workTitle).toBe('Obra Auth Guard');

    // Cache is now hot — outsider MUST STILL be rejected with FORBIDDEN before touching cache
    await expect(getQcChapterManifest({ env: {} }, prodChapId, outsiderId, false)).rejects.toThrow('FORBIDDEN');
  });

  it('keeps public site comment mentions isolated from Brevo scan_email_outbox', () => {
    const publicMentions = readFileSync(resolve('src/lib/server/mentions.ts'), 'utf8');
    const scanMentions = readFileSync(resolve('src/lib/server/scan-mentions.ts'), 'utf8');
    const commentsDir = resolve('src/routes/api/comments');
    expect(publicMentions).not.toContain('scan_email_outbox');
    expect(scanMentions).toContain("'CHAPTER_CHAT'");
    expect(scanMentions).not.toContain("'PUBLIC_COMMENT'");
    expect(commentsDir).toBeTruthy();
  });
});

describe('Wave 1 PGlite SQL Migration (20261202190000_scan_p0_supremo_core)', () => {
  let db: PGlite;
  const scanId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const workId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const ownerId = '10000000-0000-0000-0000-000000000001';
  const adminId = '10000000-0000-0000-0000-000000000002';
  const typerId = '10000000-0000-0000-0000-000000000003';
  const qcId = '10000000-0000-0000-0000-000000000004';
  const outsiderId = '10000000-0000-0000-0000-000000000099';
  const typerPosId = '20000000-0000-0000-0000-000000000001';
  const tradPosId = '20000000-0000-0000-0000-000000000002';
  const qcPosId = '20000000-0000-0000-0000-000000000003';

  const rawWsId = '30000000-0000-0000-0000-000000000001';
  const typeWsId = '30000000-0000-0000-0000-000000000002';
  const qcWsId = '30000000-0000-0000-0000-000000000003';

  const chapId = '40000000-0000-0000-0000-000000000001';
  const rawStageId = '50000000-0000-0000-0000-000000000001';
  const typeStageId = '50000000-0000-0000-0000-000000000002';
  const qcStageId = '50000000-0000-0000-0000-000000000003';

  beforeEach(async () => {
    db = new PGlite();
    await bootstrapSchema(db);
    await db.query(`INSERT INTO public.scans (id, name) VALUES ($1, 'Scan Teste')`, [scanId]);
    await db.query(`INSERT INTO public.works (id, title) VALUES ($1, 'Obra Teste')`, [workId]);
    await db.query(
      `INSERT INTO public.members (id, username, display_name) VALUES
       ($1, 'owner', 'Dono'), ($2, 'admin', 'Gerente'), ($3, 'typer', 'Typer User'), ($4, 'qc', 'QC User')`,
      [ownerId, adminId, typerId, qcId]
    );
    await db.query(
      `INSERT INTO public.scan_positions (id, scan_id, name) VALUES ($1, $2, 'Typer'), ($3, $2, 'Tradutor'), ($4, $2, 'QC')`,
      [typerPosId, scanId, tradPosId, qcPosId]
    );
    await db.query(
      `INSERT INTO public.scan_members (scan_id, user_id, role) VALUES
       ($1, $2, 'OWNER'), ($1, $3, 'ADMIN'), ($1, $4, 'MEMBER'), ($1, $5, 'MEMBER')`,
      [scanId, ownerId, adminId, typerId, qcId]
    );
    await db.query(
      `INSERT INTO public.scan_member_positions (scan_id, user_id, position_id, is_primary) VALUES
       ($1, $2, $3, true), ($1, $4, $5, true)`,
      [scanId, typerId, typerPosId, qcId, qcPosId]
    );
    await db.query(
      `INSERT INTO public.scan_workflow_stages (id, scan_id, name, slug, order_index, display_order, required_position_name, dependencies, depends_on_stage_ids) VALUES
       ($1, $2, 'RAW', 'raw', 1, 1, 'Raw Provider', '{}'::text[], '{}'::uuid[]),
       ($3, $2, 'Typeset', 'typeset', 2, 2, 'Typer', ARRAY['raw']::text[], ARRAY[$1]::uuid[]),
       ($4, $2, 'QC', 'qc', 3, 3, 'QC', ARRAY['typeset']::text[], ARRAY[$3]::uuid[])`,
      [rawWsId, scanId, typeWsId, qcWsId]
    );
    await db.query(
      `INSERT INTO public.scan_production_chapters (id, scan_id, work_id, chapter_number, chapter_label, status, current_stage_slug)
       VALUES ($1, $2, $3, 12, '12', 'IN_PROGRESS', 'typeset')`,
      [chapId, scanId, workId]
    );
    await db.query(
      `INSERT INTO public.scan_chapter_stages (id, scan_id, production_chapter_id, stage_id, status) VALUES
       ($1, $2, $3, $4, 'DONE'),
       ($5, $2, $3, $6, 'AVAILABLE'),
       ($7, $2, $3, $8, 'BLOCKED')`,
      [rawStageId, scanId, chapId, rawWsId, typeStageId, typeWsId, qcStageId, qcWsId]
    );
  });

  it('enforces 0..3d BRT deadline bounds on claim and D+1->D+2->D+3 extension limits', async () => {
    const validDue = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const tooFarDue = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();

    await expect(
      db.query(`SELECT public.claim_scan_chapter_stage_ysql($1, $2, false, $3::timestamptz, NULL)`, [
        typeStageId,
        typerId,
        tooFarDue
      ])
    ).rejects.toThrow(/DEADLINE_EXCEEDS_MAX_THREE_DAYS/);

    const claimed = await db.query<{ res: any }>(
      `SELECT public.claim_scan_chapter_stage_ysql($1, $2, false, $3::timestamptz, 'Prazo inicial') AS res`,
      [typeStageId, typerId, validDue]
    );
    expect(claimed.rows[0].res.status).toBe('IN_PROGRESS');

    const ext1 = await db.query<{ res: any }>(
      `SELECT public.extend_scan_chapter_stage_ysql($1, $2, false, NULL) AS res`,
      [typeStageId, typerId]
    );
    expect(ext1.rows[0].res.extension_count).toBe(1);

    const ext2 = await db.query<{ res: any }>(
      `SELECT public.extend_scan_chapter_stage_ysql($1, $2, false, NULL) AS res`,
      [typeStageId, typerId]
    );
    expect(ext2.rows[0].res.extension_count).toBe(2);

    // D+3 cannot extend further to D+4
    await expect(
      db.query(`SELECT public.extend_scan_chapter_stage_ysql($1, $2, false, NULL)`, [typeStageId, typerId])
    ).rejects.toThrow(/DEADLINE_EXCEEDS_MAX_THREE_DAYS/);

    // Cannot extend after expiry
    await db.query(
      `UPDATE public.scan_chapter_stages SET due_at = now() - interval '1 hour' WHERE id = $1`,
      [typeStageId]
    );
    await expect(
      db.query(`SELECT public.extend_scan_chapter_stage_ysql($1, $2, false, NULL)`, [typeStageId, typerId])
    ).rejects.toThrow(/DEADLINE_ALREADY_EXPIRED/);
  });

  it('cascades rework to downstream stages and marks downstream files stale without deleting them', async () => {
    await db.query(
      `UPDATE public.scan_chapter_stages SET status = 'DONE', assigned_to = $2 WHERE id = $1`,
      [typeStageId, typerId]
    );
    await db.query(
      `UPDATE public.scan_chapter_stages SET status = 'IN_PROGRESS', assigned_to = $2 WHERE id = $1`,
      [qcStageId, qcId]
    );
    await db.query(
      `INSERT INTO public.scan_production_files (scan_id, production_chapter_id, stage_id, stage_slug, file_name, is_current)
       VALUES
       ($1, $2, $3, 'typeset', 'typeset_v1.zip', true),
       ($1, $2, $4, 'qc', 'qc_report_v1.txt', true)`,
      [scanId, chapId, typeWsId, qcWsId]
    );

    await db.query(
      `SELECT public.return_scan_chapter_stage_ysql($1, $2, false, 'typeset', 'Corrigir fonte na página 3')`,
      [qcStageId, qcId]
    );

    const stageStates = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM public.scan_chapter_stages WHERE production_chapter_id = $1`,
      [chapId]
    );
    const byId = Object.fromEntries(stageStates.rows.map((r) => [r.id, r.status]));
    expect(byId[typeStageId]).toBe('REWORK');
    expect(byId[qcStageId]).toBe('BLOCKED');

    const files = await db.query<{ stage_slug: string; is_stale: boolean; file_name: string }>(
      `SELECT stage_slug, is_stale, file_name FROM public.scan_production_files WHERE production_chapter_id = $1 ORDER BY stage_slug`,
      [chapId]
    );
    expect(files.rows).toHaveLength(2);
    expect(files.rows.find((f) => f.stage_slug === 'typeset')?.file_name).toBe('typeset_v1.zip');
    expect(files.rows.find((f) => f.stage_slug === 'qc')?.is_stale).toBe(true);
  });

  it('allows OWNER/ADMIN to delete PUBLISHED internal pipeline rows returning deleted_vault_keys while blocking members', async () => {
    await db.query(
      `UPDATE public.scan_production_chapters SET status = 'PUBLISHED', current_stage_slug = 'publicado' WHERE id = $1`,
      [chapId]
    );
    await db.query(
      `INSERT INTO public.scan_production_files (scan_id, production_chapter_id, stage_id, file_name, storage_backend, file_key)
       VALUES ($1, $2, $3, 'final.zip', 'PRIVATE_VAULT', 'scans/s/final.zip')`,
      [scanId, chapId, typeWsId]
    );

    await expect(
      db.query(`SELECT public.delete_scan_production_chapter_ysql($1, '12', 'teste', $2, false)`, [chapId, typerId])
    ).rejects.toThrow(/DELETE_FORBIDDEN/);

    // Even p_is_global_admin=true MUST NOT bypass OWNER/ADMIN scan membership check
    await expect(
      db.query(`SELECT public.delete_scan_production_chapter_ysql($1, '12', 'teste', $2, true)`, [chapId, outsiderId])
    ).rejects.toThrow(/DELETE_FORBIDDEN/);

    const deleted = await db.query<{ res: any }>(
      `SELECT public.delete_scan_production_chapter_ysql($1, '12', 'Limpeza interna', $2, false) AS res`,
      [chapId, ownerId]
    );
    expect(deleted.rows[0].res).toMatchObject({
      success: true,
      chapter_number: 12,
      was_published_pipeline_record: true,
      public_chapter_preserved: true,
      deleted_vault_keys: ['scans/s/final.zip']
    });
  });

  it('enforces invite hierarchy (OWNER->ADMIN/MEMBER, ADMIN->MEMBER only, never OWNER), marks notifications read, and auto-drops overdue stages', async () => {
    const ownerInvite = await db.query<{ res: any }>(
      `SELECT public.create_scan_invite_ysql($1, $2, 'ADMIN', 7, ARRAY[$3]::uuid[]) AS res`,
      [scanId, ownerId, typerPosId]
    );
    expect(ownerInvite.rows[0].res.role).toBe('ADMIN');
    expect(ownerInvite.rows[0].res.position_ids).toEqual([typerPosId]);

    await expect(
      db.query(`SELECT public.create_scan_invite_ysql($1, $2, 'ADMIN', 7, '{}'::uuid[])`, [scanId, adminId])
    ).rejects.toThrow(/INVITE_ADMIN_REQUIRES_OWNER/);

    await expect(
      db.query(`SELECT public.create_scan_invite_ysql($1, $2, 'OWNER', 7, '{}'::uuid[])`, [scanId, ownerId])
    ).rejects.toThrow(/INVITE_OWNER_FORBIDDEN/);

    // Notifications read
    const notifRes = await db.query<{ id: string }>(
      `INSERT INTO public.scan_notifications (scan_id, user_id, title, is_read)
       VALUES ($1, $2, 'Aviso 1', false), ($1, $2, 'Aviso 2', false) RETURNING id`,
      [scanId, typerId]
    );
    const singleRead = await db.query<{ res: any }>(
      `SELECT public.mark_scan_notification_read_ysql($1, $2, $3) AS res`,
      [scanId, typerId, notifRes.rows[0].id]
    );
    expect(singleRead.rows[0].res).toMatchObject({ success: true, updated_count: 1, unread_count: 1 });

    const allRead = await db.query<{ res: any }>(
      `SELECT public.mark_scan_notification_read_ysql($1, $2, NULL) AS res`,
      [scanId, typerId]
    );
    expect(allRead.rows[0].res).toMatchObject({ success: true, updated_count: 1, unread_count: 0 });

    // Pre-cutover legacy overdue stage (2026-11-05, e.g. #92/#93) MUST NOT be auto-dropped
    await db.query(
      `UPDATE public.scan_chapter_stages
       SET status = 'IN_PROGRESS', assigned_to = $2, due_at = '2026-11-05T18:00:00Z'::timestamptz
       WHERE id = $1`,
      [typeStageId, typerId]
    );
    const legacyHold = await db.query<{ res: any }>(
      `SELECT public.process_expired_scan_stages_ysql($1, false) AS res`,
      [scanId]
    );
    expect(legacyHold.rows[0].res.devolved_count).toBe(0);

    // Post-cutover overdue IN_PROGRESS stage auto-drops idempotently
    await db.query(
      `UPDATE public.scan_chapter_stages
       SET status = 'IN_PROGRESS', assigned_to = $2, due_at = now() - interval '2 hours'
       WHERE id = $1`,
      [typeStageId, typerId]
    );
    const autodrop1 = await db.query<{ res: any }>(
      `SELECT public.process_expired_scan_stages_ysql($1, false) AS res`,
      [scanId]
    );
    expect(autodrop1.rows[0].res.devolved_count).toBe(1);
    expect(autodrop1.rows[0].res.events).toHaveLength(1);

    const autodrop2 = await db.query<{ res: any }>(
      `SELECT public.process_expired_scan_stages_ysql($1, false) AS res`,
      [scanId]
    );
    expect(autodrop2.rows[0].res.devolved_count).toBe(0);
  });
});
