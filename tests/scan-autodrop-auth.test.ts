// B-109: scan-autodrop must never trust the Host header; only a staff session or the Bearer token pass.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sql = vi.fn(async () => ({ rows: [{ result: { success: true, devolved_count: 0, events: [] } }] }));
vi.mock('$env/dynamic/private', () => ({ env: { NOX_STORAGE_BRIDGE_TOKEN: 'secret-token-123' } }));
vi.mock('$lib/server/yugabyte', () => ({ executeYugabyteSql: sql }));
vi.mock('$lib/server/scan-notifications', () => ({ createScanNotification: vi.fn() }));
vi.mock('$lib/server/scan-pipeline-notifications', () => ({ findEligibleUsersForWorkflowStage: vi.fn(async () => []) }));

const { GET, POST } = await import('../src/routes/api/internal/scan-autodrop/+server');

function call(handler: typeof GET, host: string, headers: Record<string, string> = {}, locals: any = {}) {
  const url = new URL(`http://${host}/api/internal/scan-autodrop`);
  const request = new Request(url, { method: handler === GET ? 'GET' : 'POST', headers });
  return (handler as any)({ request, locals, platform: undefined, url });
}

async function status(p: Promise<Response>) {
  try { return (await p).status; } catch (e: any) { return e?.status; }
}

describe('scan-autodrop authorization (B-109)', () => {
  beforeEach(() => sql.mockClear());

  for (const [name, h] of [['GET', GET], ['POST', POST]] as const) {
    it(`${name}: anonymous on localhost / forged Host / wrong token → 401 without touching the DB`, async () => {
      for (const host of ['localhost:4347', '127.0.0.1', '[::1]', 'nox.example']) {
        expect(await status(call(h, host))).toBe(401);
        expect(await status(call(h, host, { authorization: 'Bearer wrong' }))).toBe(401);
        expect(await status(call(h, host, { authorization: 'secret-token-123' }))).toBe(401);
      }
      expect(await status(call(h, 'localhost', {}, { user: { id: 'u' }, role: 'USER' }))).toBe(401);
      expect(sql).not.toHaveBeenCalled();
    });

    it(`${name}: correct Bearer or staff session → 200`, async () => {
      expect(await status(call(h, 'localhost', { authorization: 'Bearer secret-token-123' }))).toBe(200);
      expect(await status(call(h, 'nox.example', {}, { user: { id: 'u' }, role: 'ADMIN' }))).toBe(200);
      expect(sql).toHaveBeenCalledTimes(2);
    });
  }
});
