import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import * as fflate from 'fflate';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let activeDb: PGlite;
const brevoMock = vi.fn();
const uploadStorageMock = vi.fn();
const deleteTelegramMock = vi.fn();
const privateVaultState = { failWrites: false };

vi.mock('$env/dynamic/private', () => ({ env: {} }));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: vi.fn(async (sql: string, params: unknown[] = []) => {
    const res = await activeDb.query(sql, params as any[]);
    return { rows: res.rows as any[], rowCount: res.affectedRows ?? res.rows.length };
  }),
  invalidateReleasesCountCache: vi.fn(),
  invalidatePostgresLkgPrefix: vi.fn()
}));

vi.mock('$lib/server/brevo', () => ({
  sendBrevoEmail: (...args: any[]) => brevoMock(...args),
  queryBrevoEvents: vi.fn(async () => [])
}));

vi.mock('$lib/server/storage-router', () => ({
  uploadToStorageSupremo: (...args: any[]) => uploadStorageMock(...args),
  deleteTelegramObject: (...args: any[]) => deleteTelegramMock(...args),
  resolveBotDownloadClient: vi.fn(() => ({
    download: vi.fn(async () => new ReadableStream())
  }))
}));

vi.mock('$lib/server/home-cache', () => ({ invalidateHomePublicCache: vi.fn() }));
vi.mock('$lib/server/lancamentos-cache', () => ({ invalidateLancamentosCache: vi.fn() }));
vi.mock('$lib/server/trending', () => ({ invalidateTrendingCache: vi.fn() }));
vi.mock('$lib/server/obra-cache', () => ({ invalidateObraAuxCache: vi.fn() }));

vi.mock('$lib/server/private-vault', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/private-vault')>();
  return {
    ...actual,
    writeVaultBuffer: vi.fn(async (storageKey: string, data: Uint8Array) => {
      if (privateVaultState.failWrites) {
        throw new Error('VAULT_WRITE_UNAVAILABLE');
      }
      return actual.writeVaultBuffer(storageKey, data);
    })
  };
});

import {
  extractArchiveImages,
  validateAttachmentFile,
  validateStageDeliverable
} from '../src/lib/server/archive-inspector';
import { buildVaultFileResponse, cleanupChunkSession, writeVaultBuffer } from '../src/lib/server/private-vault';
import { processPendingEmailOutbox } from '../src/lib/server/notifications';
import { publishProductionChapterToWebp } from '../src/lib/server/scan-chapter-publisher';
import { GET as downloadFileGet } from '../src/routes/api/scan/production/files/[id]/+server';
import { POST as uploadPost } from '../src/routes/api/scan/production/upload/+server';

// Minimal valid 1x1 RGB PNG (IHDR + IDAT + IEND)
const VALID_1X1_PNG = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64'
  )
);

const ids = {
  scan: '70000000-0000-4000-8000-000000000001',
  owner: '70000000-0000-4000-8000-000000000002',
  outsider: '70000000-0000-4000-8000-000000000003',
  work: '70000000-0000-4000-8000-000000000004',
  stageTypeset: '70000000-0000-4000-8000-000000000005',
  stagePublicado: '70000000-0000-4000-8000-000000000006',
  prodCh: '70000000-0000-4000-8000-000000000007',
  fileId: '70000000-0000-4000-8000-000000000008',
  outboxId: '70000000-0000-4000-8000-000000000009'
};

describe('Scan archives, office docs, Unicode headers, and fault-injection resilience', () => {
  let vaultRoot: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    privateVaultState.failWrites = false;
    vaultRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-test-vault-'));
    process.env.NOX_PRIVATE_STORAGE_DIR = vaultRoot;

    activeDb = new PGlite();
    await activeDb.exec(`
      CREATE TABLE public.members (id uuid PRIMARY KEY, username text, display_name text);
      CREATE TABLE public.scan_members (scan_id uuid NOT NULL, user_id uuid NOT NULL, role text NOT NULL, hidden_by_admin boolean NOT NULL DEFAULT false, PRIMARY KEY(scan_id, user_id));
      CREATE TABLE public.scan_workflow_stages (id uuid PRIMARY KEY, scan_id uuid NOT NULL, name text NOT NULL, slug text NOT NULL);
      CREATE TABLE public.scan_production_chapters (
        id uuid PRIMARY KEY, scan_id uuid NOT NULL, work_id uuid NOT NULL, chapter_number numeric NOT NULL,
        chapter_label text, status text NOT NULL DEFAULT 'IN_PROGRESS', current_stage_slug text,
        target_chapter_id uuid, publication_version integer DEFAULT 0, published_snapshot jsonb, updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.scan_chapter_stages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scan_id uuid NOT NULL, production_chapter_id uuid, chapter_id uuid,
        stage_id uuid NOT NULL, status text NOT NULL, assigned_to uuid, updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.scan_production_files (
        id uuid PRIMARY KEY, scan_id uuid NOT NULL, production_chapter_id uuid NOT NULL, stage_id uuid NOT NULL,
        delivery_key text, file_name text NOT NULL, byte_size integer NOT NULL, mime_type text NOT NULL,
        file_key text, provider text, bot_reference text, telegram_file_id text, sha256 text,
        version integer NOT NULL DEFAULT 1, is_current boolean NOT NULL DEFAULT true
      );
      CREATE TABLE public.scan_pipeline_upload_attempts (
        id uuid PRIMARY KEY, scan_id uuid NOT NULL, production_chapter_id uuid NOT NULL, stage_id uuid NOT NULL,
        user_id uuid NOT NULL, file_name text NOT NULL, byte_size integer NOT NULL, status text NOT NULL,
        file_id uuid, error_code text, provider text, bot_reference text, telegram_message_id text, telegram_chat_id text,
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.chapters (
        id uuid PRIMARY KEY, work_id uuid NOT NULL, number numeric NOT NULL, title text NOT NULL,
        published_at timestamptz, origin text, is_fresh_release boolean, canonical_chapter_key text,
        display_number text, chapter_order_key text, chapter_kind text, edition text, language text
      );
      CREATE TABLE public.pages (chapter_id uuid NOT NULL, position integer NOT NULL, media_id uuid NOT NULL, width integer, height integer);
      CREATE TABLE public.chapter_scans (chapter_id uuid NOT NULL, scan_id uuid NOT NULL, PRIMARY KEY(chapter_id, scan_id));
      CREATE TABLE public.media (id uuid PRIMARY KEY, bot_reference text, storage_shard_id uuid);
      CREATE TABLE public.media_locations (media_id uuid PRIMARY KEY, bot_reference text, shard_id uuid, telegram_message_id text);
      CREATE TABLE public.media_records (id uuid PRIMARY KEY);
      CREATE TABLE public.storage_shards (id uuid PRIMARY KEY, channel_id text);
      CREATE TABLE public.scan_chapter_timeline (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scan_id uuid NOT NULL, production_chapter_id uuid NOT NULL,
        event_type text NOT NULL, user_id uuid, user_name text, details jsonb, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.scan_email_outbox_ysql (
        id uuid PRIMARY KEY, recipient_email text NOT NULL, subject text NOT NULL, html_body text NOT NULL,
        text_body text, priority text, event_type text, provider text,
        entity_type text, entity_id text, expires_at timestamptz, metadata jsonb,
        failure_class text, deferred_count integer NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'PENDING', delivery_status text,
        attempts integer NOT NULL DEFAULT 0, worker_id text, lease_expires_at timestamptz,
        scheduled_at timestamptz NOT NULL DEFAULT now(), send_started_at timestamptz,
        provider_request_key text, provider_message_id text, sent_at timestamptz, last_error text
      );
    `);

    await activeDb.query(`INSERT INTO public.members VALUES ($1, 'owner_qa', 'Owner QA')`, [ids.owner]);
    await activeDb.query(`INSERT INTO public.scan_members VALUES ($1, $2, 'OWNER', false)`, [ids.scan, ids.owner]);
    await activeDb.query(
      `INSERT INTO public.scan_workflow_stages VALUES ($1, $2, 'Typeset', 'typeset'), ($3, $2, 'Publicado', 'publicado')`,
      [ids.stageTypeset, ids.scan, ids.stagePublicado]
    );
    await activeDb.query(
      `INSERT INTO public.scan_production_chapters (id, scan_id, work_id, chapter_number, chapter_label, status, current_stage_slug)
       VALUES ($1, $2, $3, 99, 'Cap. 99 Fault Test', 'IN_PROGRESS', 'typeset')`,
      [ids.prodCh, ids.scan, ids.work]
    );
    await activeDb.query(
      `INSERT INTO public.scan_chapter_stages (scan_id, production_chapter_id, stage_id, status, assigned_to)
       VALUES ($1, $2, $3, 'IN_PROGRESS', $4), ($1, $2, $5, 'PENDING', NULL)`,
      [ids.scan, ids.prodCh, ids.stageTypeset, ids.owner, ids.stagePublicado]
    );
  });

  it('validates CBZ natural page ordering (#26), rejects corrupt CRC (#31), and rejects 0-byte (#205)', async () => {
    const cbzBytes = fflate.zipSync({
      '10.png': VALID_1X1_PNG,
      '2.png': VALID_1X1_PNG,
      '1.png': VALID_1X1_PNG
    });
    const extracted = await extractArchiveImages(cbzBytes, 'cap01.cbz');
    expect(extracted.format).toBe('zip');
    expect(extracted.pages.map((p) => p.name)).toEqual(['1.png', '2.png', '10.png']);

    const validCheck = await validateStageDeliverable({
      stageSlug: 'raw',
      fileName: 'cap01.cbz',
      mimeType: 'application/vnd.comicbook+zip',
      bytes: cbzBytes
    });
    expect(validCheck).toMatchObject({ ok: true, pageCount: 3, format: 'zip' });

    // Corrupted CRC / truncated ZIP (#31)
    const truncated = cbzBytes.slice(0, Math.floor(cbzBytes.byteLength * 0.65));
    const corruptRes = await validateStageDeliverable({
      stageSlug: 'raw',
      fileName: 'corrompido.cbz',
      mimeType: 'application/zip',
      bytes: truncated
    });
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) expect(['CORRUPT_ZIP_ARCHIVE', 'INVALID_ARCHIVE_MAGIC']).toContain(corruptRes.code);

    // 0-byte empty file (#205)
    const emptyRes = await validateStageDeliverable({
      stageSlug: 'clean_redraw',
      fileName: 'vazio.zip',
      mimeType: 'application/zip',
      bytes: new Uint8Array(0)
    });
    expect(emptyRes).toMatchObject({ ok: false, code: 'EMPTY_FILE' });
  });

  it('extracts and validates real .7z deliverable (#28, #47)', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-7z-test-'));
    try {
      const p1 = path.join(tmpDir, 'page01.png');
      const p2 = path.join(tmpDir, 'page02.png');
      const arch = path.join(tmpDir, 'clean.7z');
      await fsp.writeFile(p1, VALID_1X1_PNG);
      await fsp.writeFile(p2, VALID_1X1_PNG);
      await execFileAsync('7z', ['a', arch, p1, p2]);
      const archBytes = new Uint8Array(await fsp.readFile(arch));

      const res = await validateStageDeliverable({
        stageSlug: 'clean_redraw',
        fileName: 'clean_redraw.7z',
        mimeType: 'application/x-7z-compressed',
        bytes: archBytes
      });
      expect(res).toMatchObject({ ok: true, pageCount: 2, format: '7z' });
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates DOCX, ODT, RTF translation docs (#43) and blocks binary disguised as TXT (#45)', async () => {
    const docxBytes = fflate.zipSync({ 'word/document.xml': Buffer.from('<w:document/>') });
    const odtBytes = fflate.zipSync({ 'content.xml': Buffer.from('<office:document-content/>') });
    const rtfBytes = Buffer.from('{\\rtf1\\ansi Falas traduzidas}');

    expect(
      await validateStageDeliverable({ stageSlug: 'traducao', fileName: 'cap.docx', mimeType: 'application/octet-stream', bytes: docxBytes })
    ).toMatchObject({ ok: true, format: 'docx' });
    expect(
      await validateStageDeliverable({ stageSlug: 'traducao', fileName: 'cap.odt', mimeType: 'application/octet-stream', bytes: odtBytes })
    ).toMatchObject({ ok: true, format: 'odt' });
    expect(
      await validateStageDeliverable({ stageSlug: 'traducao', fileName: 'cap.rtf', mimeType: 'application/rtf', bytes: rtfBytes })
    ).toMatchObject({ ok: true, format: 'rtf' });

    const binaryAsTxt = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'falso.txt',
      mimeType: 'text/plain',
      bytes: VALID_1X1_PNG
    });
    expect(binaryAsTxt).toMatchObject({ ok: false, code: 'INVALID_TEXT_MAGIC' });

    const oversizeAttachment = await validateAttachmentFile({
      fileName: 'video-gigante.mp4',
      mimeType: 'video/mp4',
      bytes: new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]),
      maxBytes: 4 // #203 oversize check
    });
    expect(oversizeAttachment).toMatchObject({ ok: false, code: 'FILE_TOO_LARGE' });
  });

  it('preserves UTF-8 Unicode filenames in RFC 5987 Content-Disposition (#204) and enforces 401/403 download access (#208)', async () => {
    const key = `production/${ids.scan}/${ids.prodCh}/typeset/unicode-test.zip`;
    const payload = Buffer.from('PK\x03\x04unicode-check');
    await writeVaultBuffer(key, payload);
    const unicodeName = 'Capítulo – ação 01 (日本語).zip';

    const resp = await buildVaultFileResponse({
      storageKey: key,
      fileName: unicodeName,
      mimeType: 'application/zip',
      inline: false
    });
    expect(resp.status).toBe(200);
    const cd = resp.headers.get('Content-Disposition') || '';
    expect(cd).toContain(`filename*=UTF-8''${encodeURIComponent(unicodeName).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`);

    await activeDb.query(
      `INSERT INTO public.scan_production_files (id, scan_id, production_chapter_id, stage_id, file_name, byte_size, mime_type, file_key, provider)
       VALUES ($1, $2, $3, $4, $5, $6, 'application/zip', $7, 'PRIVATE_VAULT')`,
      [ids.fileId, ids.scan, ids.prodCh, ids.stageTypeset, unicodeName, payload.byteLength, key]
    );

    const unauth = await downloadFileGet({
      locals: { user: null, role: 'USER' },
      params: { id: ids.fileId },
      url: new URL(`https://projectnox.org/api/scan/production/files/${ids.fileId}`),
      request: new Request(`https://projectnox.org/api/scan/production/files/${ids.fileId}`),
      platform: {}
    } as any);
    expect(unauth.status).toBe(401);

    const forbidden = await downloadFileGet({
      locals: { user: { id: ids.outsider }, role: 'USER' },
      params: { id: ids.fileId },
      url: new URL(`https://projectnox.org/api/scan/production/files/${ids.fileId}`),
      request: new Request(`https://projectnox.org/api/scan/production/files/${ids.fileId}`),
      platform: {}
    } as any);
    expect(forbidden.status).toBe(403);
  });

  it('fault-injection #80: rolls back mid-flight chapter publish failure leaving chapters and prod stage clean', async () => {
    const zipBytes = fflate.zipSync({ '001.png': VALID_1X1_PNG, '002.png': VALID_1X1_PNG });
    const pkgKey = `production/${ids.scan}/${ids.prodCh}/typeset/pkg.zip`;
    await writeVaultBuffer(pkgKey, zipBytes);

    uploadStorageMock.mockImplementation(async () => ({
      id: crypto.randomUUID(),
      botReference: 'PARTNER_SCAN_STORAGE',
      providerKey: 'tg-file-1'
    }));

    await expect(
      publishProductionChapterToWebp({
        productionChapterId: ids.prodCh,
        scanId: ids.scan,
        targetWorkId: ids.work,
        targetChapterNumber: 99,
        actorId: ids.owner,
        latestTypesetFile: {
          provider: 'PRIVATE_VAULT',
          file_key: pkgKey,
          file_name: 'pkg.zip'
        },
        simulateMidPublishFailureAfterPage: 1
      })
    ).rejects.toThrow('SIMULATED_MID_PUBLISH_FAILURE');

    const chaptersLeft = await activeDb.query(`SELECT id FROM public.chapters`);
    const pagesLeft = await activeDb.query(`SELECT chapter_id FROM public.pages`);
    const prodState = await activeDb.query<{ status: string }>(`SELECT status, current_stage_slug FROM public.scan_production_chapters WHERE id = $1`, [ids.prodCh]);

    expect(chaptersLeft.rows).toHaveLength(0);
    expect(pagesLeft.rows).toHaveLength(0);
    expect(prodState.rows[0]?.status).toBe('IN_PROGRESS');
  });

  it('fault-injection #117: queues Brevo 503 failure for retry and sends on recovery', async () => {
    await activeDb.query(
      `INSERT INTO public.scan_email_outbox_ysql (id, recipient_email, subject, html_body, event_type, provider, status, attempts, scheduled_at)
       VALUES ($1, 'qa@example.com', 'Confirmação P0', '<p>Teste</p>', 'AUTH_CONFIRMATION', 'brevo', 'PENDING', 0, now() - interval '5 seconds')`,
      [ids.outboxId]
    );

    brevoMock.mockResolvedValueOnce({
      success: false,
      status: 503,
      error: 'Brevo temporarily unavailable (503)',
      isPermanentFailure: false
    });

    const firstRun = await processPendingEmailOutbox(5, ids.outboxId);
    expect(firstRun.failed).toBe(1);
    expect(firstRun.sent).toBe(0);

    const afterFail = await activeDb.query(
      `SELECT status, delivery_status, attempts, last_error FROM public.scan_email_outbox_ysql WHERE id = $1`,
      [ids.outboxId]
    );
    expect(afterFail.rows[0]).toMatchObject({
      status: 'PENDING',
      delivery_status: 'RETRYING',
      attempts: 1,
      last_error: 'Brevo temporarily unavailable (503)'
    });

    await activeDb.query(`UPDATE public.scan_email_outbox_ysql SET scheduled_at = now() - interval '1 second' WHERE id = $1`, [ids.outboxId]);
    brevoMock.mockResolvedValueOnce({ success: true, status: 201, messageId: '<msg-recovered-503>' });

    const secondRun = await processPendingEmailOutbox(5, ids.outboxId);
    expect(secondRun.sent).toBe(1);
    const afterRecovery = await activeDb.query(
      `SELECT status, delivery_status, provider_message_id FROM public.scan_email_outbox_ysql WHERE id = $1`,
      [ids.outboxId]
    );
    expect(afterRecovery.rows[0]).toMatchObject({
      status: 'SENT',
      delivery_status: 'ACCEPTED',
      provider_message_id: '<msg-recovered-503>'
    });
  });

  it('fault-injection #212: storage/Telegram unavailable during deliverable upload returns explicit 503 without completing stage', async () => {
    privateVaultState.failWrites = true;
    const cbzBytes = fflate.zipSync({ '01.png': VALID_1X1_PNG });
    const fd = new FormData();
    fd.set('scan_id', ids.scan);
    fd.set('production_chapter_id', ids.prodCh);
    fd.set('stage_id', ids.stageTypeset);
    fd.set('file', new File([cbzBytes], 'entrega-falha.zip', { type: 'application/zip' }));

    const res = await uploadPost({
      locals: { user: { id: ids.owner }, role: 'USER' },
      request: new Request('https://projectnox.org/api/scan/production/upload', { method: 'POST', body: fd }),
      platform: {}
    } as any);

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.code).toBe('FINALIZE_FAILED');

    const files = await activeDb.query(`SELECT id FROM public.scan_production_files WHERE production_chapter_id = $1`, [ids.prodCh]);
    const prod = await activeDb.query<{ status: string }>(`SELECT status FROM public.scan_production_chapters WHERE id = $1`, [ids.prodCh]);
    expect(files.rows).toHaveLength(0);
    expect(prod.rows[0]?.status).toBe('IN_PROGRESS');
    await cleanupChunkSession('nonexistent');
  });

  it('retries transient Telegram upload failures with purpose scan_chapter without falling back to editorial', async () => {
    const zipBytes = fflate.zipSync({ '001.png': VALID_1X1_PNG });
    const pkgKey = `production/${ids.scan}/${ids.prodCh}/typeset/retry-pkg.zip`;
    await writeVaultBuffer(pkgKey, zipBytes);

    uploadStorageMock.mockReset();
    uploadStorageMock
      .mockRejectedValueOnce(new Error('Telegram indisponível'))
      .mockResolvedValueOnce({
        id: crypto.randomUUID(),
        botReference: 'PARTNER_SCAN_STORAGE',
        providerKey: 'tg-file-retry-ok'
      });

    const published = await publishProductionChapterToWebp({
      productionChapterId: ids.prodCh,
      scanId: ids.scan,
      targetWorkId: ids.work,
      targetChapterNumber: 101,
      actorId: ids.owner,
      latestTypesetFile: {
        provider: 'PRIVATE_VAULT',
        file_key: pkgKey,
        file_name: 'retry-pkg.zip'
      }
    });

    expect(published.pageCount).toBe(1);
    expect(uploadStorageMock).toHaveBeenCalledTimes(2);
    expect(uploadStorageMock.mock.calls[0]?.[0]?.purpose).toBe('scan_chapter');
    expect(uploadStorageMock.mock.calls[1]?.[0]?.purpose).toBe('scan_chapter');
  });

  it('guards concurrent publishes on the same production chapter allowing 1 completion and rejecting duplicate in-flight', async () => {
    const zipBytes = fflate.zipSync({ '001.png': VALID_1X1_PNG });
    const pkgKey = `production/${ids.scan}/${ids.prodCh}/typeset/lock-pkg.zip`;
    await writeVaultBuffer(pkgKey, zipBytes);

    uploadStorageMock.mockReset();
    uploadStorageMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return {
        id: crypto.randomUUID(),
        botReference: 'PARTNER_SCAN_STORAGE',
        providerKey: 'tg-file-lock-ok'
      };
    });

    const opts = {
      productionChapterId: ids.prodCh,
      scanId: ids.scan,
      targetWorkId: ids.work,
      targetChapterNumber: 102,
      actorId: ids.owner,
      latestTypesetFile: {
        provider: 'PRIVATE_VAULT',
        file_key: pkgKey,
        file_name: 'lock-pkg.zip'
      }
    };

    const [r1, r2] = await Promise.allSettled([
      publishProductionChapterToWebp(opts),
      publishProductionChapterToWebp(opts)
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason?.message || rejected[0].reason)).toContain('CHAPTER_PUBLISH_IN_PROGRESS');

    const chRows = await activeDb.query(`SELECT id FROM public.chapters WHERE work_id = $1 AND number = 102`, [ids.work]);
    expect(chRows.rows).toHaveLength(1);
  });
});
