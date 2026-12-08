import { describe, expect, it, vi } from 'vitest';
import {
  adminWorkHref,
  adminChapterHref,
  buildChapterDisambiguationMap,
  isAdminUuid,
} from '../src/lib/admin-urls';
import { COHERENT_SOURCE_FILTERS, sourceState } from '../src/lib/importer-sources';
import { errorLifecycleCategory, retryBlocker, humanizeImporterError } from '../src/lib/importer-errors';
import { gapState } from '../src/lib/importer-gaps';

describe('Onda 5 — URLs amigáveis do admin', () => {
  it('gera links canônicos com slug para obras e capítulos, com fallback seguro para UUID sem slug', () => {
    const work = { id: '72f7ab78-8f4d-428e-9404-4826390fd223', slug: 'myriad-realms-gatekeeper' };
    expect(adminWorkHref(work)).toBe('/admin/obras/myriad-realms-gatekeeper');
    expect(adminWorkHref(work, '#capitulos')).toBe('/admin/obras/myriad-realms-gatekeeper#capitulos');
    expect(adminWorkHref({ id: work.id, slug: null })).toBe('/admin/obras/72f7ab78-8f4d-428e-9404-4826390fd223');

    const ch = {
      id: 'a4b21a06-46e7-5635-a4ca-3945645f303d',
      number: 200,
      display_number: '200',
      chapter_kind: 'chapter',
      edition: 'default',
      language: 'pt-BR',
    };
    expect(adminChapterHref(work, ch)).toBe('/admin/obras/myriad-realms-gatekeeper/capitulos/capitulo-200');
  });

  it('suporta capítulos decimais, 0, extra, edição, idioma e desambiguacão determinística (--<6hex>)', () => {
    const work = { id: '72f7ab78-8f4d-428e-9404-4826390fd223', slug: 'solo-test' };
    const chapters = [
      { id: '11111111-1111-4111-8111-111111111111', number: 0, display_number: '0', chapter_kind: 'chapter', edition: 'default', language: 'pt-BR' },
      { id: '22222222-2222-4222-8222-222222222222', number: 12.5, display_number: '12.5', chapter_kind: 'chapter', edition: 'default', language: 'pt-BR' },
      { id: 'abcdef12-3333-4333-8333-333333333333', number: 5, display_number: '5', chapter_kind: 'chapter', edition: 'default', language: 'pt-BR' },
      { id: 'fedcba98-4444-4444-8444-444444444444', number: 5, display_number: '5', chapter_kind: 'chapter', edition: 'default', language: 'pt-BR' },
      { id: '55555555-5555-4555-8555-555555555555', number: 1, display_number: '1', chapter_kind: 'special', title: 'Extra 1', edition: 'revised', language: 'en' },
    ];
    const map = buildChapterDisambiguationMap(chapters);
    expect(map.get('11111111-1111-4111-8111-111111111111')?.slug).toBe('capitulo-0');
    expect(map.get('22222222-2222-4222-8222-222222222222')?.slug).toBe('capitulo-12-5');
    expect(map.get('abcdef12-3333-4333-8333-333333333333')?.disambiguated).toBe(true);
    expect(map.get('abcdef12-3333-4333-8333-333333333333')?.slug).toBe('capitulo-5--abcdef');
    expect(map.get('fedcba98-4444-4444-8444-444444444444')?.slug).toBe('capitulo-5--fedcba');
    const uniqueExtra = map.get('55555555-5555-4555-8555-555555555555');
    expect(uniqueExtra?.disambiguated).toBe(false);
    expect(uniqueExtra?.slug).toBe('extra-1-revised-en');
    expect(adminChapterHref(work, uniqueExtra!.slug)).toBe(`/admin/obras/solo-test/capitulos/${uniqueExtra!.slug}`);
  });

  it('resolveAdminWork e resolveAdminChapter protegem nova/novo, redirecionam UUID/slug antigo e tratam 302', async () => {
    vi.resetModules();
    const sqlMock = vi.fn();
    vi.doMock('$lib/server/postgres', () => ({ executePostgresSql: sqlMock }));
    const { resolveAdminWork, resolveAdminChapter } = await import('../src/lib/server/admin-urls');

    // Reserved routes /nova and /novo skip unnecessary full chapter queries
    const nw = await resolveAdminWork('nova', '', undefined);
    expect(nw).toEqual({ isNew: true, work: null });

    const nc = await resolveAdminChapter({ id: '72f7ab78-8f4d-428e-9404-4826390fd223', slug: 'obra-x' }, 'novo', '', undefined);
    expect(nc.isNew).toBe(true);
    expect(sqlMock).not.toHaveBeenCalled();

    // UUID access redirects 302 to friendly slug preserving query string
    sqlMock.mockResolvedValueOnce({
      rows: [{ id: '72f7ab78-8f4d-428e-9404-4826390fd223', slug: 'myriad-realms-gatekeeper', title: 'Guardião' }],
    });
    await expect(
      resolveAdminWork('72f7ab78-8f4d-428e-9404-4826390fd223', '?tab=cap', undefined),
    ).rejects.toMatchObject({ status: 302, location: '/admin/obras/myriad-realms-gatekeeper?tab=cap' });

    // Previous slug via audit_log (works for drafts too) redirects 302
    sqlMock.mockResolvedValueOnce({ rows: [] });
    sqlMock.mockResolvedValueOnce({ rows: [{ slug: 'novo-slug-bonito' }] });
    await expect(
      resolveAdminWork('slug-antigo-rascunho', '', undefined),
    ).rejects.toMatchObject({ status: 302, location: '/admin/obras/novo-slug-bonito' });

    expect(isAdminUuid('nova')).toBe(false);
    expect(isAdminUuid('72f7ab78-8f4d-428e-9404-4826390fd223')).toBe(true);
  });
});

describe('Onda 5 — Taxonomia de Fontes, Erros, Lacunas e Endpoint de Recuperação', () => {
  it('alinhamento de estados em Fontes (inclui RECOVERING e RAMP_1/RAMP_2 em 5 grupos coerentes)', () => {
    const now = Date.now();
    expect(COHERENT_SOURCE_FILTERS.map((f) => f.key)).toEqual(['healthy', 'recovering', 'degraded', 'cooldown', 'unavailable']);
    expect(sourceState({ enabled: true, status: 'PROBING', health_state: 'RECOVERING', recovery_stage: 'RAMP_1' }, now)).toBe('recovering');
    expect(sourceState({ enabled: true, status: 'COOLDOWN', cooldown_until: new Date(now + 60_000).toISOString() }, now)).toBe('cooldown');
    expect(sourceState({ enabled: true, status: 'ACTIVE', health_state: 'HEALTHY' }, now)).toBe('healthy');
  });

  it('classificação honesta de Erros guarda replay bruto de UPLOAD_OUTCOME_UNKNOWN e separa categorias e lacunas', () => {
    const rowRetry = { state: 'RETRY_WAIT', reason: 'fetch failed', next_run_at: new Date(Date.now() + 60_000).toISOString() };
    expect(errorLifecycleCategory(rowRetry)).toBe('auto_recovering');
    const rowUploadUnknown = { state: 'BLOCKED', reason: 'UPLOAD_OUTCOME_UNKNOWN: DB_RECEIPT_WRITE_FAILED' };
    expect(errorLifecycleCategory(rowUploadUnknown)).toBe('active');
    expect(retryBlocker(rowUploadUnknown, null, Date.now())).toContain('duplicar páginas');
    const rowConflict = { state: 'BLOCKED', reason: 'CHAPTER_NUMBER_COLLISION: already published' };
    expect(errorLifecycleCategory(rowConflict)).toBe('human_action');
    expect(retryBlocker(rowConflict, null, Date.now())).toContain('Exige correção manual');
    const humanized = humanizeImporterError('MANHASTRO_INVALID_CHAPTER_RESPONSE');
    expect(humanized.title).toBeTruthy();
    expect(gapState('RETRY_WAIT', 'fetch failed').detailKey).toBe('auto_recuperando');
    expect(gapState('BLOCKED', 'CLIENT_SIDE_ANTI_SCRAPE_BLOCKED').detailKey).toBe('impedimento_externo');
  });

  it('RBAC e guarda de concorrência em POST /api/admin/importer/recuperar', async () => {
    vi.resetModules();
    const mockGetLatest = vi.fn(async () => ({ id: 'run-1', status: 'DISPATCHED' }));
    const mockTrigger = vi.fn(async () => ({ run: { id: 'run-1', status: 'DISPATCHED' }, alreadyRunning: true }));
    vi.doMock('$lib/server/importer-recovery', () => ({
      getLatestRecoveryRun: mockGetLatest,
      triggerRecoveryRun: mockTrigger,
    }));
    const { GET, POST } = await import('../src/routes/api/internal/importer/recuperar/+server');

    const denied = await POST({
      locals: { user: { id: 'u1' }, role: 'READER' },
      request: new Request('http://local/api/admin/importer/recuperar', { method: 'POST', body: '{}' }),
    });
    expect(denied.status).toBe(403);

    const okGet = await GET({ locals: { user: { id: 'u1' }, role: 'ADMIN' } });
    expect(okGet.status).toBe(200);

    const dupPost = await POST({
      locals: { user: { id: 'u1' }, role: 'ADMIN' },
      request: new Request('http://local/api/admin/importer/recuperar', { method: 'POST', body: '{}' }),
    });
    expect(dupPost.status).toBe(200);
    expect(await dupPost.json()).toMatchObject({ alreadyRunning: true });
  });

  it('triggerRecoveryRun chama withPostgresTransaction com (env, callback) na ordem correta', async () => {
    vi.resetModules();
    vi.doUnmock('$lib/server/importer-recovery');
    const txCalls: Array<{ firstIsEnv: boolean; secondIsFn: boolean }> = [];
    vi.doMock('$lib/server/importer-snapshot', () => ({ invalidateImporterSnapshotCache: vi.fn() }));
    vi.doMock('$lib/server/postgres', () => ({
      executePostgresSql: vi.fn(async (sql: string) => {
        if (/INSERT INTO public\.importer_recovery_runs/i.test(sql)) {
          return { rows: [{ id: '99999999-9999-4999-8999-999999999999' }] };
        }
        if (/FROM public\.importer_recovery_runs r/i.test(sql)) {
          return { rows: [{ id: '99999999-9999-4999-8999-999999999999', status: 'COMPLETED', in_processing_count: 0, live_completed_count: 0 }] };
        }
        return { rows: [] };
      }),
      withPostgresTransaction: vi.fn(async (envArg: any, fnArg: any) => {
        txCalls.push({ firstIsEnv: Boolean(envArg?.marker), secondIsFn: typeof fnArg === 'function' });
        const client = {
          query: vi.fn(async () => ({ rows: [{ analyzed: 0, human_review: 0, external_blocked: 0 }] })),
        };
        return await fnArg(client);
      }),
    }));
    const { triggerRecoveryRun } = await import('../src/lib/server/importer-recovery');
    const res = await triggerRecoveryRun(
      { marker: true },
      { triggerType: 'MANUAL_GLOBAL', actorId: '11111111-1111-4111-8111-111111111111' },
    );
    expect(txCalls).toEqual([{ firstIsEnv: true, secondIsFn: true }]);
    expect(res.alreadyRunning).toBe(false);
    expect(res.run.id).toBe('99999999-9999-4999-8999-999999999999');
  });
});
