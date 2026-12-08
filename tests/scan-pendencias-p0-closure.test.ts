import { readFileSync } from 'node:fs';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { validateStageDeliverable } from '$lib/server/archive-inspector';
import {
  MAX_IMMEDIATE_OUTBOX_DISPATCHES,
  scheduleImmediateOutboxTask
} from '$lib/server/immediate-outbox';

const ROOT = process.cwd();
const readSrc = (relPath: string) => readFileSync(path.join(ROOT, relPath), 'utf8');

describe('P0 Pendencias Closure — Traducao invalid files (#45) & small valid Typeset (4.1)', () => {
  it('rejects binary PNG, ELF, PDF and NUL bytes disguised as .txt/.md in traducao', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const elfBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
    const nulText = new Uint8Array([0x4f, 0x6c, 0x61, 0x00, 0x4d, 0x75, 0x6e, 0x64, 0x6f]);

    for (const [name, bytes] of [
      ['cap10.txt', pngBytes],
      ['cap10.md', elfBytes],
      ['cap10.txt', pdfBytes],
      ['cap10.txt', nulText]
    ] as const) {
      const res = await validateStageDeliverable({ stageSlug: 'traducao', fileName: name, mimeType: '', bytes });
      expect(res.ok).toBe(false);
    }
  });

  it('rejects conflicting binary/media MIME types even if bytes look like UTF-8 text', async () => {
    const validText = strToU8('Fala 1: Olá mundo!\nFala 2: Tudo certo.');
    for (const badMime of ['image/png', 'application/pdf', 'application/zip', 'application/x-dosexec']) {
      const res = await validateStageDeliverable({
        stageSlug: 'traducao',
        fileName: 'roteiro.txt',
        mimeType: badMime,
        bytes: validText
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('INVALID_TEXT_MIME');
    }
  });

  it('rejects 0-byte, blocked extensions, corrupt/empty .docx, zip-slip .docx, malformed XML and invalid .rtf', async () => {
    const empty = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'vazio.txt',
      mimeType: '',
      bytes: new Uint8Array(0)
    });
    expect(empty.ok).toBe(false);

    const exe = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'script.exe',
      mimeType: '',
      bytes: strToU8('texto')
    });
    expect(exe.ok).toBe(false);

    const corruptDocx = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'corrompido.docx',
      mimeType: '',
      bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xab])
    });
    expect(corruptDocx.ok).toBe(false);

    const noXmlDocx = zipSync({ 'other/readme.txt': strToU8('sem document xml') });
    const missingDocRes = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'sem-doc.docx',
      mimeType: '',
      bytes: noXmlDocx
    });
    expect(missingDocRes.ok).toBe(false);

    const badXmlDocx = zipSync({ 'word/document.xml': strToU8('not xml at all') });
    const badXmlRes = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'bad-xml.docx',
      mimeType: '',
      bytes: badXmlDocx
    });
    expect(badXmlRes.ok).toBe(false);

    const zipSlipDocx = zipSync({
      '../evil.txt': strToU8('pwn'),
      'word/document.xml': strToU8('<w:document/>')
    });
    const slipRes = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'slip.docx',
      mimeType: '',
      bytes: zipSlipDocx
    });
    expect(slipRes.ok).toBe(false);
    if (!slipRes.ok) expect(slipRes.code).toBe('UNSAFE_OFFICE_ARCHIVE_PATH');

    const badRtf = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'falso.rtf',
      mimeType: '',
      bytes: strToU8('Texto puro sem cabecalho rtf')
    });
    expect(badRtf.ok).toBe(false);
  });

  it('accepts legitimate .txt, .md, .docx, .odt, .rtf and valid small (< 50 KB) Typeset ZIP', async () => {
    const txtOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'traducao.txt',
      mimeType: 'text/plain; charset=utf-8',
      bytes: strToU8('Página 1:\n— Vamos avançar!')
    });
    expect(txtOk.ok).toBe(true);

    const mdOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'traducao.md',
      mimeType: 'text/markdown',
      bytes: strToU8('# Capítulo 10\nFala traduzida.')
    });
    expect(mdOk.ok).toBe(true);

    const docxOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'traducao.docx',
      mimeType: '',
      bytes: zipSync({ 'word/document.xml': strToU8('<w:document><w:body/></w:document>') })
    });
    expect(docxOk.ok).toBe(true);

    const odtOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'traducao.odt',
      mimeType: '',
      bytes: zipSync({ 'content.xml': strToU8('<office:document-content/>') })
    });
    expect(odtOk.ok).toBe(true);

    const rtfOk = await validateStageDeliverable({
      stageSlug: 'traducao',
      fileName: 'traducao.rtf',
      mimeType: '',
      bytes: strToU8('{\\rtf1\\ansi Capitulo 10}')
    });
    expect(rtfOk.ok).toBe(true);

    // Valid small (<50 KB) PNG inside Typeset ZIP must be accepted
    const tinyPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89
    ]);
    const smallTypesetZip = zipSync({ '001.png': tinyPng });
    expect(smallTypesetZip.byteLength).toBeLessThan(50_000);
    const smallTypesetRes = await validateStageDeliverable({
      stageSlug: 'typeset',
      fileName: 'typeset-pequeno.zip',
      mimeType: '',
      bytes: smallTypesetZip
    });
    expect(smallTypesetRes.ok).toBe(true);
  });
});

describe('P0 1.4 — Immediate outbox burst capacity & drain', () => {
  it('supports up to 12 concurrent dispatches and drains burst queue without dropping tasks', async () => {
    expect(MAX_IMMEDIATE_OUTBOX_DISPATCHES).toBe(12);
    let completed = 0;
    const total = 18;
    const done = new Promise<void>((resolve) => {
      for (let i = 0; i < total; i++) {
        const scheduled = scheduleImmediateOutboxTask(async () => {
          await new Promise((r) => setTimeout(r, 15));
          completed += 1;
          if (completed === total) resolve();
        });
        expect(scheduled).toBe(true);
      }
    });
    await done;
    expect(completed).toBe(total);
  });
});

describe('P2 visual polish & catalog policy source invariants', () => {
  it('positions AchievementNotifier at bottom-left on desktop and above mobile bottom nav so navbar, Fixadas, and subheaders stay unobstructed (3.1 / §09.3)', () => {
    const src = readSrc('src/lib/components/AchievementNotifier.svelte');
    expect(src).toContain('bottom: calc(20px + env(safe-area-inset-bottom));');
    expect(src).toContain('left: 20px;');
    expect(src).toContain('bottom: calc(74px + env(safe-area-inset-bottom));');
    expect(src).not.toContain('top: calc(86px + env(safe-area-inset-top));');
    expect(src).not.toContain('top: calc(76px + env(safe-area-inset-top));');
  });

  it('keeps Equipe bold inline in Cargos callout (3.2) and specific stageLabel in modals (3.3)', () => {
    const pageSrc = readSrc('src/routes/scan/+page.svelte');
    expect(pageSrc).toContain('.callout-info-box p strong');
    const wsSrc = readSrc('src/routes/scan/components/EditorialStageWorkspace.svelte');
    expect(wsSrc).toContain('stageLabel={stageModalLabel}');
    expect(wsSrc).not.toContain('< 50_000');
  });

  it('uses Portuguese timeline labels & accurate fromStage resolution (3.4) and clear unpublished work warnings (4.2)', () => {
    const detailsSrc = readSrc('src/routes/scan/components/ChapterDetailsView.svelte');
    expect(detailsSrc).toContain('formatTimelineEventLabel(ev.event_type)');
    expect(detailsSrc).toContain('Devolvida por prazo expirado');
    expect(detailsSrc).toContain('CHAPTER_PUBLISHED:');
    expect(detailsSrc).toContain('formatStageSlugLabel(ev.stage_slug)');

    const pageSrc = readSrc('src/routes/scan/+page.svelte');
    expect(pageSrc).toContain('activeWorkspaceChapter?.current_stage_slug');

    const preSrc = readSrc('src/routes/scan/components/PreAprovadoStageView.svelte');
    expect(preSrc).not.toContain('size < 50_000');
    expect(preSrc).toContain('unpublished-work-warning');
    expect(preSrc).toContain('portalToBody');

    const pubSrc = readSrc('src/routes/scan/components/PublicadoStageView.svelte');
    expect(pubSrc).toContain('draft-work-badge');
    expect(pubSrc).toContain('resolveWorkMeta');

    const serverSrc = readSrc('src/routes/scan/+page.server.ts');
    const publishedMatches = serverSrc.match(/'published',\s*work\.published/g) ?? [];
    expect(publishedMatches.length).toBeGreaterThanOrEqual(3);
  });
});
