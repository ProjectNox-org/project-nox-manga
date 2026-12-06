import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeYugabyteSql: vi.fn(async (): Promise<{ rows: any[]; rowCount: number }> => ({ rows: [], rowCount: 0 }))
}));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: mocks.executeYugabyteSql,
  withYugabyteReadSession: vi.fn(async (_env: any, fn: (env: any) => Promise<any>) => fn(_env))
}));

vi.mock('$lib/server/session-cache', () => ({
  invalidateUserSession: vi.fn()
}));

import { evaluateStageClaim } from '../src/lib/scan-roles';
import { loadUnifiedCosmeticsAndTitles } from '../src/lib/server/cosmetics-inventory';
import { actions as scanActions } from '../src/routes/scan/+page.server';
import { POST as equipPost } from '../src/routes/api/shop/equip/+server';

describe('Scan Permissions, Typeset Claim, and Scan Titles', () => {
  beforeEach(() => {
    mocks.executeYugabyteSql.mockReset();
    mocks.executeYugabyteSql.mockResolvedValue({ rows: [], rowCount: 0 });
  });

  it('allows OWNER with Typer editorial role to claim Typeset and passes deadline to claimStage', async () => {
    const claimState = evaluateStageClaim('OWNER', [{ name: 'Typer' }], 'typeset');
    expect(claimState.canClaim).toBe(true);
    expect(claimState.isAdminOverride).toBe(false);

    const nonTyperMember = evaluateStageClaim('MEMBER', [{ name: 'Tradutor' }], 'typeset');
    expect(nonTyperMember.canClaim).toBe(false);

    mocks.executeYugabyteSql.mockResolvedValueOnce({
      rows: [{ result: { success: true, status: 'IN_PROGRESS' } }],
      rowCount: 1
    });
    const fd = new FormData();
    fd.set('chapter_stage_id', 'stage-1');
    fd.set('due_at', new Date(Date.now() + 86400_000).toISOString());
    const res: any = await scanActions.claimStage({
      request: { formData: async () => fd },
      locals: { user: { id: 'user-owner' }, role: 'ADMIN' },
      platform: { env: {} }
    } as any);

    expect(res.success).toBe(true);
    expect(mocks.executeYugabyteSql).toHaveBeenCalledWith(
      expect.stringContaining('claim_scan_chapter_stage_ysql($1, $2, $3, $4::timestamptz, $5)'),
      expect.arrayContaining(['stage-1', 'user-owner', true]),
      expect.anything()
    );
  });

  it('enforces OWNER/MANAGER-only chapter deletion and maps SQL errors cleanly', async () => {
    mocks.executeYugabyteSql.mockRejectedValueOnce(new Error('DELETE_FORBIDDEN'));
    const fdDenied = new FormData();
    fdDenied.set('production_chapter_id', 'chap-1');
    fdDenied.set('confirmation', '88');
    const deniedRes: any = await scanActions.deleteProductionChapter({
      request: { formData: async () => fdDenied },
      locals: { user: { id: 'user-member' }, role: 'USER' },
      platform: { env: {} }
    } as any);
    expect(deniedRes.status).toBe(403);

    mocks.executeYugabyteSql.mockResolvedValueOnce({
      rows: [{ result: { success: true, chapter_number: 88 } }],
      rowCount: 1
    });
    const fdOwner = new FormData();
    fdOwner.set('production_chapter_id', 'chap-1');
    fdOwner.set('confirmation', '88');
    const okRes: any = await scanActions.deleteProductionChapter({
      request: { formData: async () => fdOwner },
      locals: { user: { id: 'user-owner' }, role: 'USER' },
      platform: { env: {} }
    } as any);
    expect(okRes.success).toBe(true);
  });

  it('generates all 6 Scan titles for OWNER + 5 editorial positions and resolves equipped position title', async () => {
    const scanId = '04872e99-37ad-4d45-aed4-35759d0eae33';
    const typerPosId = 'b690471a-4b96-4036-a10f-8814a47b774a';

    const memberRow = {
      id: 'u1', xp: 0, equipped_title_id: null, equipped_site_title_id: null,
      equipped_scan_title_id: `scan:${scanId}:pos:${typerPosId}`,
      equipped_badge_id: null, equipped_banner_id: null, equipped_comment_banner_id: null,
      avatar_frame_id: null, name_color: null, equipped_medal_id: null,
      privacy_show_scans: true, privacy_scan_mode: 'PRIMARY', admin_hide_scan_badges: false
    };

    mocks.executeYugabyteSql
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // member_inventory
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // freeShopTitles
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // access_roles
      .mockResolvedValueOnce({
        rows: [{
          scan_id: scanId, role: 'OWNER', is_public: true, hidden_by_admin: false,
          created_at: '2026-09-10T00:00:00Z', s_id: scanId, s_name: 'Project Nox',
          s_slug: 'project-nox', s_logo_id: null, s_preposition: 'da'
        }],
        rowCount: 1
      }) // scan_members
      .mockResolvedValueOnce({
        rows: [
          { scan_id: scanId, is_primary: false, position_id: 'p1', position_name: 'Raw Provider', is_public: true, hidden_by_admin: false },
          { scan_id: scanId, is_primary: false, position_id: 'p2', position_name: 'Tradutor', is_public: true, hidden_by_admin: false },
          { scan_id: scanId, is_primary: true, position_id: 'p3', position_name: 'Clean/Redraw', is_public: true, hidden_by_admin: false },
          { scan_id: scanId, is_primary: false, position_id: typerPosId, position_name: 'Typer', is_public: true, hidden_by_admin: false },
          { scan_id: scanId, is_primary: false, position_id: 'p5', position_name: 'Revisor (QC)', is_public: true, hidden_by_admin: false }
        ],
        rowCount: 5
      }) // scan_member_positions
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }); // hall_of_fame

    const inv = await loadUnifiedCosmeticsAndTitles(memberRow, { isSelf: true }, {});
    const scanTitles = inv.items.filter((i) => i.title_category === 'SCAN');
    expect(scanTitles.map((t) => t.name)).toEqual([
      '👑 Dono · Project Nox',
      'Clean/Redraw · Project Nox',
      'Raw Provider · Project Nox',
      'Tradutor · Project Nox',
      'Typer · Project Nox',
      'Revisor (QC) · Project Nox'
    ]);
    expect(inv.activeTitles).toEqual([
      expect.objectContaining({
        category: 'SCAN',
        id: `scan:${scanId}:pos:${typerPosId}`,
        name: 'Typer · Project Nox'
      })
    ]);
  });

  it('rejects equipping a Scan position title if member does not hold that active position', async () => {
    mocks.executeYugabyteSql
      .mockResolvedValueOnce({ rows: [{ scan_id: 's1', role: 'MEMBER' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await expect(
      equipPost({
        request: new Request('https://projectnox.org/api/shop/equip', {
          method: 'POST',
          body: JSON.stringify({ kind: 'TITLE', slot: 'SCAN_TITLE', itemId: 'scan:s1:pos:missing-pos' })
        }),
        locals: { user: { id: 'u2' }, role: 'USER' },
        platform: { env: {} }
      } as any)
    ).rejects.toMatchObject({ status: 403 });
  });
});
