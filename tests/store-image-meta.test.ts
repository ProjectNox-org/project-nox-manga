import { describe, expect, it, vi } from 'vitest';
import { encode as encodePng } from 'fast-png';

const TINY_PNG = new Uint8Array(encodePng({ width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]), channels: 4 }));

const upload = vi.hoisted(() => vi.fn(async () => ({ id: 'm1' })));
vi.mock('$env/dynamic/private', () => ({ env: { TELEGRAM_BOT_TOKEN: 'test' } }));
vi.mock('$lib/server/storage-router', () => ({ uploadToStorageSupremo: upload }));
vi.mock('$lib/server/postgres', () => ({ executePostgresSql: vi.fn() }));
vi.mock('$lib/media-validation', () => ({
  inspectImage: () => ({ mime: 'image/png', width: 1, height: 1 })
}));

import { storeImage } from '../src/lib/server/media';

describe('storeImage metadata comes only from the caller', () => {
  it('ignores client purpose/scan/chapter fields in FormData', async () => {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(32)]));
    form.set('purpose', 'staff_manual');
    form.set('scan_id', 'victim-scan');
    form.set('chapter_id', 'victim-chapter');
    await storeImage(form, 'u1', 'avatar');
    expect(upload).toHaveBeenLastCalledWith(
      expect.objectContaining({
        purpose: 'avatar',
        scanId: undefined,
        chapterId: undefined,
        accessClass: 'PUBLIC'
      })
    );
  });

  it('ignores client headers on raw uploads and uses caller meta', async () => {
    const request = new Request('https://x/api/upload', {
      method: 'POST',
      body: new Uint8Array(32),
      headers: { 'x-media-purpose': 'staff_manual', 'x-scan-id': 'victim', 'x-access-class': 'STAFF_ONLY' }
    });
    await storeImage(request, 'u1', 'scan_candidate_media', {});
    expect(upload).toHaveBeenLastCalledWith(
      expect.objectContaining({ purpose: 'scan_candidate_media', scanId: undefined, accessClass: 'PUBLIC' })
    );
    await storeImage(
      new Request('https://x', { method: 'POST', body: TINY_PNG }),
      'u1',
      'scan_chapter',
      { scanId: 's1', workId: 'w1' }
    );
    expect(upload).toHaveBeenLastCalledWith(
      expect.objectContaining({ purpose: 'scan_chapter', scanId: 's1', workId: 'w1' })
    );
  });
});
