import { describe, expect, it, vi } from 'vitest';

const queries: string[] = [];
let sameVersion = true;
vi.mock('$lib/server/yugabyte', () => ({
  withYugabyteTransaction: async (_env: any, fn: any) =>
    fn({
      query: async (sql: string) => (
        queries.push(sql), { rows: [{ id: '00000000-0000-4000-8000-000000000001', same: sameVersion }], rowCount: 1 }
      ),
    }),
}));

import { PUBLIC_SETTING_KEYS, runEditorAction, runOwnerAction } from '../src/lib/server/editor-actions';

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
    queries.length = 0;
    await runEditorAction('work', { ...base, expected_updated_at: undefined }, 'a');
    expect(queries.some((q) => q.includes('FOR UPDATE'))).toBe(false);
  });
});
