import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async () => {
    throw new Error('relation "importer_chapter_manifest" column secret_internal does not exist');
  },
}));

import { GET } from '../src/routes/api/internal/importer/manifest/+server';

const call = (role: string) =>
  (GET as any)({ url: new URL('https://nox.invalid/api/internal/importer/manifest?workId=w1'), locals: { user: { id: 'u' }, role }, platform: { env: {} } });

describe('importer manifest endpoint (OBS-003)', () => {
  it.each(['GERENTE', 'SCAN_LEADER', 'USER'])('refuses %s', async (role) => {
    expect((await call(role)).status).toBe(403);
  });

  it('does not leak the database error text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call('ADMIN');
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret_internal');
  });
});
