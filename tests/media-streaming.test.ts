import { describe, it, expect, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ download: vi.fn(), resolveSessionData: vi.fn(), media: { id: '11111111-1111-4111-8111-111111111111', provider: 'telegram', storage_ready: true, status: 'ACTIVE', access_class: 'PUBLIC', bot_reference: 'MANGA_STORAGE_01', mime: 'image/jpeg', sha256: 'test', provider_key: 'file' } }));
vi.mock('$lib/server/storage-router', () => ({ resolveBotDownloadClient: () => ({ download: mocks.download }), normalizeBotReference: (x: string) => x, deduceMangaShardFromFileId: () => null }));
vi.mock('$lib/server/session-cache', () => ({ extractFullAuthCookie: vi.fn(), decodeSessionJwt: vi.fn(), resolveSessionData: mocks.resolveSessionData }));
vi.mock('$lib/server/postgres', () => ({
  fetchMediaMetadataFromPostgres: vi.fn(async () => mocks.media),
  executePostgresSql: vi.fn(async () => ({ rows: [] }))
}));
import { GET } from '../src/routes/media/[id]/+server';

describe('public media delivery', () => {
  it('returns the upstream stream without waiting for the full image or querying Auth', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    mocks.download.mockResolvedValue(stream);
    const response = await GET({ locals: {}, params: { id: mocks.media.id }, request: new Request('https://nox.invalid/media/' + mocks.media.id), cookies: { getAll: vi.fn() } });
    expect(response.status).toBe(200);
    expect(mocks.resolveSessionData).not.toHaveBeenCalled();
    const reader = response.body!.getReader();
    controller.enqueue(new Uint8Array([255, 216, 255]));
    expect((await reader.read()).value).toEqual(new Uint8Array([255, 216, 255]));
    controller.close();
    expect((await reader.read()).done).toBe(true);
  });
});
