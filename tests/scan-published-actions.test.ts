import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildPublishedStageItems,
  isCatalogChapterPublished,
  mapPublishedChapterApiError
} from '../src/lib/scan-published-items';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

describe('scan published chapter actions', () => {
  it('migration defines blocks, audit, functions and importer guard', () => {
    const sql = read('supabase/migrations/20261128180000_scan_chapter_unpublish_delete.sql');
    for (const t of [
      'chapter_publication_blocks',
      'admin_chapter_actions',
      'admin_unpublish_chapter',
      'admin_delete_chapter',
      'chapters_block_autopublish_trg',
      'DELETED_ADMIN',
      'UNPUBLISHED_FOR_REVISION'
    ]) {
      expect(sql).toContain(t);
    }

    const hardeningSql = read('yugabyte/migrations/20261205020000_scan_published_actions_hardening.sql');
    expect(hardeningSql).toContain('chapter_scans');
    expect(hardeningSql).toContain("'MANAGER'");
    expect(hardeningSql).toContain('CHAPTER_ALREADY_DELETED');
  });

  it('endpoint restricts to global admins or scan managers and maps errors accurately', () => {
    const api = read('src/routes/api/scan/published-chapter/+server.ts');
    expect(api).toContain("'ADMIN', 'STAFF_SITE'");
    expect(api).toContain('admin_scan_may_manage');
    expect(api).toContain('admin_delete_chapter');
    expect(api).toContain('admin_unpublish_chapter');
    expect(api).toContain('mapPublishedChapterApiError');
  });

  it('reader blocks deleted chapters', () => {
    const page = read('src/routes/ler/[id]/+page.server.ts');
    expect(page).toContain('chapter_publication_blocks');
    expect(page).toContain("publicationBlock === 'DELETED_ADMIN'");
  });

  it('published tab exposes both actions with distinct confirmations', () => {
    const ui = read('src/routes/scan/components/PublicadoStageView.svelte');
    expect(ui).toContain('Despublicar');
    expect(ui).toContain('Excluir');
    expect(ui).toContain('Confirmar despublicação');
    expect(ui).toContain('Confirmar exclusão');
    expect(ui).toContain('canManagePublished');
    expect(ui).toContain('Remover da Pipeline');
  });

  it('excludes deleted or unpublished Céu Distante Ch 84 while keeping Ch 83', () => {
    expect(
      isCatalogChapterPublished({ id: 'ch-83', number: 83, published_at: '2026-09-22T21:20:04.846Z' })
    ).toBe(true);
    expect(
      isCatalogChapterPublished({ id: 'ch-84', number: 84, published_at: null })
    ).toBe(false);
    expect(
      isCatalogChapterPublished({
        id: 'ch-84-blocked',
        number: 84,
        published_at: '2026-10-30T02:49:07.030Z',
        publication_block_mode: 'DELETED_ADMIN'
      })
    ).toBe(false);

    const items = buildPublishedStageItems({
      works: [{ id: 'w-ceu', title: 'Céu Distante', slug: 'distant-sky', published: true }],
      catalogChapters: [
        {
          id: '9f1064fe-6f24-4681-a72e-b49f8b76266e',
          number: 83,
          title: '',
          published_at: '2026-09-22T21:20:04.846Z',
          works: { id: 'w-ceu', title: 'Céu Distante', slug: 'distant-sky', published: true }
        },
        {
          id: 'e9f6bcb6-d84d-4294-ae8a-cfdbddfbbcbc',
          number: 84,
          title: 'Capítulo 84',
          published_at: null,
          publication_block_mode: 'DELETED_ADMIN',
          works: { id: 'w-ceu', title: 'Céu Distante', slug: 'distant-sky', published: true }
        }
      ],
      productionChapters: []
    });

    expect(items).toHaveLength(1);
    expect(items[0].chapterNumber).toBe(83);
    expect(items[0].catalogSyncState).toBe('PUBLISHED');
    expect(items[0].isAvailableInCatalog).toBe(true);
  });

  it('flags orphan production PUBLISHED rows whose target chapter was unpublished or removed', () => {
    const items = buildPublishedStageItems({
      works: [{ id: 'w-1', title: 'Céu Distante', slug: 'distant-sky', published: true }],
      catalogChapters: [],
      productionChapters: [
        {
          id: 'prod-87',
          work_id: 'w-1',
          chapter_number: 87,
          chapter_label: 'Cap 87 Órfão',
          status: 'PUBLISHED',
          target_chapter_id: '00000000-0000-4000-8000-000000000087',
          target_chapter_exists: true,
          target_published_at: null,
          target_publication_block: 'DELETED_ADMIN',
          updated_at: '2026-12-01T10:00:00Z'
        }
      ]
    });

    expect(items).toHaveLength(1);
    expect(items[0].catalogSyncState).toBe('MISSING_OR_UNPUBLISHED');
    expect(items[0].isAvailableInCatalog).toBe(false);
    expect(items[0].productionChapterId).toBe('prod-87');
  });

  it('handles PostgreSQL Date objects returned by direct SQL joins on production chapters', () => {
    const items = buildPublishedStageItems({
      works: [{ id: 'w-1', title: 'Céu Distante', slug: 'distant-sky', published: true }],
      catalogChapters: [],
      productionChapters: [
        {
          id: 'prod-85',
          work_id: 'w-1',
          chapter_number: 85,
          chapter_label: 'Cap 85 Live Date',
          status: 'PUBLISHED',
          target_chapter_id: '00000000-0000-4000-8000-000000000085',
          target_chapter_exists: true,
          target_published_at: new Date('2026-12-01T18:00:00.000Z'),
          target_publication_block: null,
          updated_at: new Date('2026-12-01T18:00:00.000Z')
        }
      ]
    });

    expect(items).toHaveLength(1);
    expect(items[0].catalogSyncState).toBe('PUBLISHED');
    expect(items[0].isAvailableInCatalog).toBe(true);
    expect(items[0].publishedAt).toBe('2026-12-01T18:00:00.000Z');
  });

  it('maps uppercase PostgreSQL RPC errors accurately without hiding failures', () => {
    expect(mapPublishedChapterApiError('ERROR: FORBIDDEN_SCAN_SCOPE').status).toBe(403);
    expect(mapPublishedChapterApiError('CHAPTER_NOT_FOUND').status).toBe(404);
    expect(mapPublishedChapterApiError('CHAPTER_NOT_PUBLISHED').status).toBe(409);
    expect(mapPublishedChapterApiError('CHAPTER_ALREADY_DELETED').status).toBe(409);
    expect(mapPublishedChapterApiError('ACTOR_REQUIRED').status).toBe(401);
  });
});
