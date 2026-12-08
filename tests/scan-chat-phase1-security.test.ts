import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(async (): Promise<{ rows: any[]; rowCount: number }> => ({ rows: [], rowCount: 0 })),
  statVaultObject: vi.fn(async () => ({ exists: true, size: 128 })),
  buildVaultFileResponse: vi.fn(() => new Response('ok', { status: 200 })),
  writeVaultBuffer: vi.fn(async () => ({ byteSize: 128, sha256: 'abc' })),
  deleteVaultObject: vi.fn(async () => {}),
  validateAttachmentFile: vi.fn(async () => ({ ok: true, resolvedMime: 'image/png', message: '', code: '' })),
  dispatchScanMentions: vi.fn(async (_payload?: { deepLink?: string; [key: string]: any }) => ({ count: 0, notifiedUserIds: [] })),
  createScanNotification: vi.fn(async () => ({ created: true })),
  resolveScanSlugById: vi.fn(async () => ({ id: 'scan-1', slug: 'project-nox' }))
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresLkg: async (_k: string, fn: () => Promise<any>) => fn(),
  withPostgresReadSession: async (_env: any, fn: (e: any) => Promise<any>) => fn(_env),
  invalidatePostgresLkgPrefix: vi.fn()
}));

vi.mock('$lib/server/private-vault', () => ({
  statVaultObject: mocks.statVaultObject,
  buildVaultFileResponse: mocks.buildVaultFileResponse,
  writeVaultBuffer: mocks.writeVaultBuffer,
  deleteVaultObject: mocks.deleteVaultObject,
  readVaultBuffer: vi.fn()
}));

vi.mock('$lib/server/archive-inspector', () => ({
  validateAttachmentFile: mocks.validateAttachmentFile,
  detectMagicKind: vi.fn(),
  extractArchiveImages: vi.fn()
}));

vi.mock('$lib/server/scan-mentions', () => ({
  dispatchScanMentions: mocks.dispatchScanMentions
}));

vi.mock('$lib/server/scan-notifications', () => ({
  createScanNotification: mocks.createScanNotification
}));

vi.mock('$lib/scan-url', () => ({
  normalizeScanSlug: (s: string) => s,
  buildScanWorkspaceUrl: (s: string) => `/scan/${s}`,
  isUuidString: (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || '')),
  RESERVED_SCAN_SLUGS: new Set()
}));

vi.mock('$lib/server/scan-slugs', () => ({
  resolveScanSlugById: mocks.resolveScanSlugById,
  resolveScanBySlugOrHistory: vi.fn(),
  recordScanSlugHistory: vi.fn(),
  resolveUniqueScanSlug: vi.fn()
}));

import { GET as getAttachment } from '../src/routes/api/scan/attachments/[id]/+server';
import { POST as uploadAttachment } from '../src/routes/api/scan/attachments/upload/+server';
import { actions as scanActions } from '../src/routes/scan/+page.server';

const SCAN_ID = '04872e99-37ad-4d45-aed4-35759d0eae33';
const ATT_ID = '11111111-2222-4333-8444-555555555555';
const CH_ID = '22222222-2222-4333-8444-555555555555';
const MSG_ID = '33333333-2222-4333-8444-555555555555';
const USER_ID = '44444444-2222-4333-8444-555555555555';

describe('Phase 1 security: private channel attachment isolation + reactMessage/editMessage', () => {
  beforeEach(() => {
    mocks.executePostgresSql.mockReset();
    mocks.dispatchScanMentions.mockClear();
  });

  it('denies GET /api/scan/attachments/[id] (403) when SCAN_CHAT attachment belongs to a private channel the Scan member cannot view', async () => {
    mocks.executePostgresSql
      .mockResolvedValueOnce({
        rows: [
          {
            id: ATT_ID,
            scan_id: SCAN_ID,
            context_type: 'SCAN_CHAT',
            context_id: CH_ID,
            storage_provider: 'PRIVATE_VAULT',
            storage_reference: 'attachments/test.png',
            original_filename: 'test.png',
            mime_type: 'image/png',
            size: 128
          }
        ],
        rowCount: 1
      })
      .mockResolvedValueOnce({ rows: [{ role: 'MEMBER' }], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [
          {
            id: CH_ID,
            scan_id: SCAN_ID,
            is_private: true,
            inherit_category_permissions: false,
            allowed_roles: ['OWNER', 'ADMIN'],
            allowed_position_ids: ['99999999-2222-4333-8444-555555555555'],
            allowed_user_ids: [],
            denied_user_ids: []
          }
        ],
        rowCount: 1
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const res = await getAttachment({
      locals: { user: { id: USER_ID }, role: 'USER' },
      params: { id: ATT_ID },
      url: new URL(`https://projectnox.org/api/scan/attachments/${ATT_ID}`),
      request: new Request(`https://projectnox.org/api/scan/attachments/${ATT_ID}`),
      platform: {}
    });

    expect(res.status).toBe(403);
  });

  it('denies POST /api/scan/attachments/upload (403) into a read-only or blocked private SCAN_CHAT channel', async () => {
    mocks.executePostgresSql
      .mockResolvedValueOnce({ rows: [{ role: 'MEMBER' }], rowCount: 1 })
      .mockResolvedValueOnce({
        rows: [
          {
            id: CH_ID,
            scan_id: SCAN_ID,
            type: 'CHAT',
            is_private: false,
            inherit_category_permissions: false,
            write_mode: 'READ_ONLY',
            write_roles: ['OWNER', 'ADMIN']
          }
        ],
        rowCount: 1
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const fd = new FormData();
    fd.set('scan_id', SCAN_ID);
    fd.set('context_type', 'SCAN_CHAT');
    fd.set('context_id', CH_ID);
    fd.set('file', new File([new Uint8Array([1, 2, 3])], 'sample.png', { type: 'image/png' }));

    const res = await uploadAttachment({
      locals: { user: { id: USER_ID }, role: 'USER' },
      request: { formData: async () => fd },
      platform: {}
    });

    expect(res.status).toBe(403);
  });

  it('blocks reactMessage (403) for revoked members or members without access to private channel', async () => {
    // Non-member / revoked hidden_by_admin=true -> JOIN scan_members yields 0 rows
    mocks.executePostgresSql.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const fd1 = new FormData();
    fd1.set('messageId', MSG_ID);
    fd1.set('emoji', '🔥');
    const r1: any = await scanActions.reactMessage({
      request: { formData: async () => fd1 },
      locals: { user: { id: USER_ID }, role: 'USER' },
      platform: {}
    } as any);
    expect(r1.status).toBe(403);

    // Member of Scan, but denied access to private channel
    mocks.executePostgresSql
      .mockResolvedValueOnce({
        rows: [
          {
            scan_id: SCAN_ID,
            deleted_at: null,
            id: CH_ID,
            is_private: true,
            inherit_category_permissions: false,
            allowed_roles: ['OWNER', 'ADMIN'],
            allowed_position_ids: [],
            allowed_user_ids: [],
            denied_user_ids: [],
            member_role: 'MEMBER'
          }
        ],
        rowCount: 1
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const fd2 = new FormData();
    fd2.set('messageId', MSG_ID);
    fd2.set('emoji', '🔥');
    const r2: any = await scanActions.reactMessage({
      request: { formData: async () => fd2 },
      locals: { user: { id: USER_ID }, role: 'USER' },
      platform: {}
    } as any);
    expect(r2.status).toBe(403);
  });

  it('blocks editMessage (403) in READ_ONLY channel and emits slug deepLink when author has write access', async () => {
    // Blocked because channel became READ_ONLY for this author
    mocks.executePostgresSql
      .mockResolvedValueOnce({
        rows: [
          {
            message_id: MSG_ID,
            message_user_id: USER_ID,
            scan_id: SCAN_ID,
            channel_id: CH_ID,
            deleted_at: null,
            id: CH_ID,
            name: 'geral',
            type: 'CHAT',
            is_private: false,
            inherit_category_permissions: false,
            write_mode: 'READ_ONLY',
            member_role: 'MEMBER'
          }
        ],
        rowCount: 1
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const fdBlocked = new FormData();
    fdBlocked.set('messageId', MSG_ID);
    fdBlocked.set('content', 'Editado sem permissao');
    const rBlocked: any = await scanActions.editMessage({
      request: { formData: async () => fdBlocked },
      locals: { user: { id: USER_ID }, role: 'USER' },
      platform: {}
    } as any);
    expect(rBlocked.status).toBe(403);

    // Allowed edit -> uses /scan/<slug> deepLink
    mocks.executePostgresSql
      .mockResolvedValueOnce({
        rows: [
          {
            message_id: MSG_ID,
            message_user_id: USER_ID,
            scan_id: SCAN_ID,
            channel_id: CH_ID,
            deleted_at: null,
            id: CH_ID,
            name: 'geral',
            type: 'CHAT',
            is_private: false,
            inherit_category_permissions: false,
            write_mode: 'ALL',
            member_role: 'MEMBER'
          }
        ],
        rowCount: 1
      })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({
        rows: [{ id: MSG_ID, scan_id: SCAN_ID, channel_id: CH_ID, user_id: USER_ID, content: 'Editado ok @user' }],
        rowCount: 1
      })
      .mockResolvedValueOnce({ rows: [{ name: 'Project Nox' }], rowCount: 1 });

    const fdOk = new FormData();
    fdOk.set('messageId', MSG_ID);
    fdOk.set('content', 'Editado ok @user');
    const rOk: any = await scanActions.editMessage({
      request: { formData: async () => fdOk },
      locals: { user: { id: USER_ID }, role: 'USER' },
      platform: {}
    } as any);
    expect(rOk.success).toBe(true);
    expect(mocks.dispatchScanMentions).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchScanMentions.mock.calls[0]?.[0]?.deepLink).toBe(
      `/scan/project-nox?tab=chat&channelId=${CH_ID}&messageId=${MSG_ID}#msg-${MSG_ID}`
    );
  });

  it('returns 403 (not 404) in postMessage when active channel exists but user is not a Scan member', async () => {
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [
        {
          scan_id: SCAN_ID,
          name: 'geral',
          type: 'CHAT',
          category_id: null,
          inherit_category_permissions: false,
          is_archived: false,
          member_role: null
        }
      ],
      rowCount: 1
    });

    const fd = new FormData();
    fd.set('channelId', CH_ID);
    fd.set('content', 'Tentativa externa');
    const res: any = await scanActions.postMessage({
      request: { formData: async () => fd },
      locals: { user: { id: USER_ID }, role: 'USER' },
      platform: {}
    } as any);
    expect(res.status).toBe(403);
  });

  it('migrates legacy category_id IS NULL channels when updateCategory runs with old_category', async () => {
    const LEGACY_CAT_ID = '55555555-2222-4333-8444-555555555555';
    mocks.executePostgresSql
      .mockResolvedValueOnce({ rows: [{ role: 'OWNER' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: LEGACY_CAT_ID, name: 'Produção', display_order: 10 }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: LEGACY_CAT_ID, name: 'Produção Editada' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });

    const fd = new FormData();
    fd.set('scan_id', SCAN_ID);
    fd.set('old_category', 'Produção');
    fd.set('name', 'Produção Editada');
    const res: any = await scanActions.updateCategory({
      request: { formData: async () => fd },
      locals: { user: { id: USER_ID }, role: 'USER' },
      url: new URL(`https://projectnox.org/scan/project-nox`),
      params: { slug: 'project-nox' },
      platform: {}
    } as any);

    expect(res.success).toBe(true);
    const lastCall = mocks.executePostgresSql.mock.calls.at(-1) as unknown as [string, any[]];
    expect(lastCall[0]).toContain('category_id IS NULL');
    expect(lastCall[1]).toEqual([SCAN_ID, LEGACY_CAT_ID, 'Produção Editada', 'Produção']);
  });
});
