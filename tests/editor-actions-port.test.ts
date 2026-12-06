import { describe, expect, it, vi } from 'vitest';

const queries: string[] = [];
const calls: { sql: string; params: any[] }[] = [];
let sameVersion = true;
let dbEditorialVersion = 1;
let shopExists = true;
let workGone = false;
let storedSlug = 't';
vi.mock('$lib/server/yugabyte', () => ({
  withYugabyteTransaction: async (_env: any, fn: any) =>
    fn({
      query: async (sql: string, params: any[] = []) => {
        queries.push(sql);
        calls.push({ sql, params });
        if (workGone && sql.includes('FOR UPDATE')) return { rows: [], rowCount: 0 };
        if (sql.includes('SELECT id, name, status, is_active FROM public.shop_items')) {
          return shopExists ? { rows: [{ id: params[0], name: 'Existente', status: 'ACTIVE', is_active: true }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes('SELECT price_xp FROM public.shop_items')) return { rows: [{ price_xp: 100 }], rowCount: 1 };
        if (sql.includes('SELECT slug, title')) return { rows: [{ slug: storedSlug, title: 'T', kind: 'MANHWA', tags: [] }], rowCount: 1 };
        if (sql.includes('INSERT INTO public.works')) {
          return { rows: [{ id: '00000000-0000-4000-8000-000000000001', editorial_version: dbEditorialVersion + 1, updated_at: '2026-12-06T00:00:00.000Z' }], rowCount: 1 };
        }
        return { rows: [{ id: '00000000-0000-4000-8000-000000000001', editorial_version: dbEditorialVersion, same: sameVersion }], rowCount: 1 };
      },
    }),
}));

import { PUBLIC_SETTING_KEYS, cleanAliases, runEditorAction, runOwnerAction } from '../src/lib/server/editor-actions';
import { buildWorkHistory } from '../src/lib/server/work-history';
import { clearDynamicNameColors, getNameColorInfo, registerDynamicNameColor } from '../src/lib/name-colors';
import { clearDynamicBanners, registerDynamicBanner, resolveBannerBackground } from '../src/lib/cosmetic-banners';
import { resolveStoragePoolForPurpose } from '../src/lib/server/storage-router';

describe('editor/owner action port (B-044)', () => {
  it('never lets the panel write the Importer control keys stored in settings', async () => {
    queries.length = 0;
    for (const key of ['importer_protective_stop', 'importer_p0_cycle_state', 'importer_chapter_admission_cap']) {
      await expect(runOwnerAction('setting', { key, value: '{}' }, 'actor')).rejects.toThrow('não pode ser alterada');
    }
    expect(queries.some((q) => q.includes('UPDATE public.settings'))).toBe(false);
    expect(PUBLIC_SETTING_KEYS).toContain('contact');
  });

  it('records the acting user in the audit log (auth.uid() does not exist on PG18)', async () => {
    queries.length = 0;
    await runEditorAction('archive', { id: '00000000-0000-4000-8000-000000000001' }, 'actor');
    expect(queries.at(-1)).toContain('INSERT INTO public.audit_log');
    expect(queries.join('\n')).not.toContain('auth.uid');
  });

  it('refuses to publish without confirmation of the final material', async () => {
    await expect(
      runEditorAction('publish', { id: '00000000-0000-4000-8000-000000000001' }, 'actor')
    ).rejects.toThrow('Confirme que este é o material final');
  });

  it('rejects a work kind, status or year that the public site cannot render', async () => {
    const base = { title: 'T', slug: 't', kind: 'MANHWA', status: 'ONGOING' };
    await expect(runEditorAction('work', { ...base, kind: 'XYZ' }, 'a')).rejects.toThrow('Formato');
    await expect(runEditorAction('work', { ...base, status: 'READING' }, 'a')).rejects.toThrow('Status');
    await expect(runEditorAction('work', { ...base, year: 'abc' }, 'a')).rejects.toThrow('Ano');
    await expect(runEditorAction('work', { ...base, kind: 'UNKNOWN', status: 'UNKNOWN' }, 'a')).resolves.toMatchObject({ ok: true });
  });

  it('refuses to overwrite a work saved by someone else since it was opened (B-053)', async () => {
    const base = { id: '00000000-0000-4000-8000-000000000001', title: 'T', slug: 't', kind: 'MANHWA', status: 'ONGOING', expected_updated_at: '2026-12-03T06:00:00.000Z' };
    sameVersion = false;
    await expect(runEditorAction('work', base, 'a')).rejects.toMatchObject({ status: 409 });
    sameVersion = true;
    await expect(runEditorAction('work', base, 'a')).resolves.toMatchObject({ ok: true });
    // B30-017: saving a work deleted meanwhile must not recreate it through the upsert
    workGone = true;
    await expect(runEditorAction('work', { ...base, expected_updated_at: undefined }, 'a')).rejects.toMatchObject({ status: 409 });
    workGone = false;
    queries.length = 0;
    await runEditorAction('work', { ...base, id: undefined, expected_updated_at: undefined }, 'a');
    expect(queries.some((q) => q.includes('FOR UPDATE'))).toBe(false);
  });

  it('replaces pages of an existing chapter only with explicit confirmation, auditing before/after (M08-ZIP)', async () => {
    const d = { id: '00000000-0000-4000-8000-000000000001', work_id: '00000000-0000-4000-8000-000000000002', pages: ['00000000-0000-4000-8000-0000000000aa'] };
    await expect(runEditorAction('replace_pages', d, 'a')).rejects.toThrow('Confirme a substituição');
    calls.length = 0;
    await expect(runEditorAction('replace_pages', { ...d, confirmed_replace: true }, 'a')).resolves.toMatchObject({ ok: true });
    expect(calls.some((c) => c.sql.includes('DELETE FROM public.pages'))).toBe(true);
    expect(calls.some((c) => c.sql.includes('INSERT INTO public.chapters'))).toBe(false);
    const audit = calls.find((c) => c.sql.includes('INSERT INTO public.audit_log'))!;
    expect(JSON.parse(audit.params[3]).changes.pages.after).toEqual(d.pages);
  });

  it('rejects a slug the public URL cannot carry (B04-005)', async () => {
    const base = { title: 'T', kind: 'MANHWA', status: 'ONGOING' };
    for (const slug of ['Torre de Deus', 'torre_de_deus', 'ação', 'a--b', '-a', 'a/b']) {
      await expect(runEditorAction('work', { ...base, slug }, 'a')).rejects.toThrow('Slug inválido');
    }
    await expect(runEditorAction('work', { ...base, slug: 'torre-de-deus-2' }, 'a')).resolves.toMatchObject({ ok: true });
  });

  it('cleans aliases: trims, drops empties, repeats and copies of the title, keeps order (B04-007/008)', () => {
    expect(cleanAliases([' Tower of God ', '', 'tower of god', 'Sinui Tap', 'Torre de Deus', 'TORRE DE DEUS'], 'Torre de Deus')).toEqual({
      aliases: ['Tower of God', 'Sinui Tap'],
      dropped: 3,
    });
    expect(cleanAliases(undefined, 'X')).toEqual({ aliases: [], dropped: 0 });
  });

  it('keeps the previous slug in the audit entry when the slug changes (B04-004)', async () => {
    const base = { id: '00000000-0000-4000-8000-000000000001', title: 'T', kind: 'MANHWA', status: 'ONGOING' };
    storedSlug = 'antigo';
    calls.length = 0;
    await expect(runEditorAction('work', { ...base, slug: 'novo' }, 'a')).resolves.toMatchObject({ previous_slug: 'antigo' });
    const audit = calls.find((c) => c.sql.includes('INSERT INTO public.audit_log'))!;
    expect(JSON.parse(audit.params[3])).toMatchObject({ slug: 'novo', previous_slug: 'antigo' });
    // B30-022: the audit carries a before/after diff of the changed fields only
    expect(JSON.parse(audit.params[3]).changes.slug).toEqual({ before: 'antigo', after: 'novo' });
    expect(JSON.parse(audit.params[3]).changes).not.toHaveProperty('title');
    storedSlug = 'novo';
    const same = await runEditorAction('work', { ...base, slug: 'novo' }, 'a');
    expect(same).not.toHaveProperty('previous_slug');
  });

  it('lists who changed which fields, newest first (B04-022)', () => {
    const h = buildWorkHistory([
      { created_at: '2026-12-03T10:00:00Z', actor: 'Ana', metadata: { title: 'B', aliases: ['x', 'y'], tags: ['2', '1'] } },
      { created_at: '2026-12-02T10:00:00Z', actor: null, metadata: { title: 'A', aliases: ['x', 'y'], tags: ['1', '2'] } },
    ]);
    expect(h).toEqual([
      { at: '2026-12-03T10:00:00Z', actor: 'Ana', fields: ['Título'] },
      { at: '2026-12-02T10:00:00Z', actor: 'Conta removida', fields: ['Primeiro registro no histórico'] },
    ]);
  });

  it('guards shop pricing: no negative price, bad hex, Staff price change or silent overwrite on create (B24)', async () => {
    const item = { id: 'qa-cor', name: 'Cor', kind: 'NAME_COLOR', price_xp: 100, style_data: { color: '#aabbcc' } };
    await expect(runEditorAction('shop_item', { ...item, price_xp: -1 }, 'a', undefined, 'ADMIN')).rejects.toThrow('negativo');
    await expect(runEditorAction('shop_item', { ...item, style_data: { color: 'red;x' } }, 'a', undefined, 'ADMIN')).rejects.toThrow('hexadecimal');
    await expect(runEditorAction('shop_item', { ...item, price_xp: 5 }, 'a', undefined, 'STAFF_SITE')).rejects.toMatchObject({ code: '42501' });
    await expect(runEditorAction('shop_item', item, 'a', undefined, 'STAFF_SITE')).resolves.toMatchObject({ ok: true });
    await expect(runEditorAction('shop_item', { ...item, price_xp: 5 }, 'a', undefined, 'MODERATOR')).resolves.toMatchObject({ ok: true });
    shopExists = true;
    await expect(runEditorAction('shop_item', { ...item, create: true }, 'a', undefined, 'ADMIN')).rejects.toMatchObject({ status: 409 });
    shopExists = false;
    calls.length = 0;
    await runEditorAction('shop_item', { ...item, create: true }, 'a', undefined, 'ADMIN');
    expect(calls.find((c) => c.sql.includes('INSERT INTO public.shop_items'))?.sql).not.toContain('ON CONFLICT');
    await expect(
      runEditorAction('shop_item', { ...item, is_animated: true, style_data: { color: '', animationClass: 'nox-anim-grad-flow', style: 'background-image: linear-gradient(135deg, #111, #222);' } }, 'a', undefined, 'ADMIN')
    ).resolves.toMatchObject({ ok: true });
  });

  it('uses editorial_version to ignore updated_at drift while detecting real concurrent edits (Point 04)', async () => {
    const base = { id: '00000000-0000-4000-8000-000000000001', title: 'T', slug: 't', kind: 'MANHWA', status: 'ONGOING', expected_editorial_version: 1, expected_updated_at: '2026-12-03T06:00:00.000Z' };
    sameVersion = false;
    dbEditorialVersion = 1;
    await expect(runEditorAction('work', base, 'a')).resolves.toMatchObject({ ok: true, editorial_version: 2 });
    dbEditorialVersion = 2;
    await expect(runEditorAction('work', base, 'a')).rejects.toMatchObject({ status: 409 });
    await expect(runEditorAction('work', { ...base, force_overwrite: true }, 'a')).resolves.toMatchObject({ ok: true, editorial_version: 3 });
    dbEditorialVersion = 1;
    sameVersion = true;
  });

  it('propagates dynamic shop color/banner edits and routes cosmetic uploads to PROFILE_MEDIA (Points 07 & 08)', () => {
    clearDynamicNameColors();
    clearDynamicBanners();
    registerDynamicNameColor('color_violeta_eter', { color: '#123456', animationClass: 'nox-color-static' }, 'Violeta Editado');
    expect(getNameColorInfo('color_violeta_eter').rawColor).toBe('#123456');
    registerDynamicNameColor('custom_neon_1', { animationClass: 'nox-anim-grad-flow', style: 'background-image: linear-gradient(135deg, #00f, #0ff);' });
    expect(getNameColorInfo('custom_neon_1').isAnimated).toBe(true);
    registerDynamicBanner('banner_nebulosa_vazio', '/media/11111111-1111-4111-8111-111111111111', {});
    expect(resolveBannerBackground('banner_nebulosa_vazio')).toContain('/media/11111111-1111-4111-8111-111111111111');
    expect(resolveStoragePoolForPurpose('cosmetic')).toBe('PROFILE_MEDIA');
  });

  it('reorders shop items in one statement and rejects duplicate ids (B25-017)', async () => {
    calls.length = 0;
    await runEditorAction('shop_order', { ids: ['b', 'a'] }, 'a', undefined, 'STAFF_SITE');
    const upd = calls.find((c) => c.sql.includes('order_index = o.pos * 10'));
    expect(upd?.params[0]).toEqual(['b', 'a']);
    await expect(runEditorAction('shop_order', { ids: ['a', 'a'] }, 'a')).rejects.toThrow('inválida');
  });
});
