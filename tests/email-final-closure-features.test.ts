import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(),
  withPostgresTransaction: vi.fn(),
  sendMailjetEmail: vi.fn(),
  sendSendPulseEmail: vi.fn(),
  sendBrevoEmail: vi.fn(),
  sendResendEmail: vi.fn(),
  dispatchScanMentions: vi.fn()
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresTransaction: mocks.withPostgresTransaction,
  invalidateReleasesCountCache: vi.fn(),
  invalidatePostgresLkgPrefix: vi.fn(),
  withPostgresLkg: vi.fn(),
  withPostgresReadSession: vi.fn()
}));
vi.mock('$lib/server/providers/mailjet', () => ({
  sendMailjetEmail: mocks.sendMailjetEmail,
  getMailjetAccountHealth: vi.fn(),
  queryMailjetMessageStatus: vi.fn()
}));
vi.mock('$lib/server/providers/resend', () => ({
  sendResendEmail: mocks.sendResendEmail,
  getResendAccountHealth: vi.fn(),
  queryResendEmailStatus: vi.fn()
}));
vi.mock('$lib/server/providers/sendpulse', () => ({
  sendSendPulseEmail: mocks.sendSendPulseEmail,
  getSendPulseAccountHealth: vi.fn()
}));
vi.mock('$lib/server/brevo', () => ({
  sendBrevoEmail: mocks.sendBrevoEmail,
  getBrevoAccountQuota: vi.fn()
}));
vi.mock('$lib/server/scan-mentions', () => ({
  dispatchScanMentions: mocks.dispatchScanMentions
}));
vi.mock('$lib/server/session-cache', () => ({
  invalidateUserSession: vi.fn()
}));
vi.mock('$lib/server/admin-cache', () => ({
  invalidateAdminStaffCache: vi.fn(),
  invalidateAdminTicketsCache: vi.fn()
}));

import { notifyAdminsForModeration, notifyStaffForReport } from '../src/lib/server/notifications';
import { setMemberSiteRoleAndAudit, setMemberSuspensionAndAudit } from '../src/lib/server/admin-rbac';
import { dispatchDeadlineWarnings, dispatchUnclaimedStageReminders } from '../src/lib/server/pipeline-reminders';
import { actions as scanActions } from '../src/routes/scan/+page.server';

const SCAN_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR_ID = '22222222-2222-4222-8222-222222222222';
const STAFF_ID = '33333333-3333-4333-8333-333333333333';
const MOD_ID = '44444444-4444-4444-8444-444444444444';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';
const MEMBER_B = '66666666-6666-4666-8666-666666666666';
const REPORT_ID = '77777777-7777-4777-8777-777777777777';

beforeEach(() => {
  mocks.executePostgresSql.mockReset();
  mocks.withPostgresTransaction.mockReset();
  mocks.sendMailjetEmail.mockReset();
  mocks.sendSendPulseEmail.mockReset();
  mocks.sendBrevoEmail.mockReset();
  mocks.sendResendEmail.mockReset();
  mocks.dispatchScanMentions.mockReset();
  mocks.sendMailjetEmail.mockResolvedValue({ success: true, status: 200, provider: 'mailjet', messageId: 'mj-1' });
  mocks.sendSendPulseEmail.mockResolvedValue({ success: true, status: 201, provider: 'sendpulse', messageId: 'sp-1' });
  mocks.sendBrevoEmail.mockResolvedValue({ success: true, status: 201, provider: 'brevo', messageId: 'br-1' });
  mocks.sendResendEmail.mockResolvedValue({ success: true, status: 200, provider: 'resend', messageId: 'rs-1' });
  mocks.dispatchScanMentions.mockResolvedValue({ count: 0, notifiedUserIds: [] });
});

describe('Sections 02–06 Final Closure Operational Flows & RBAC', () => {
  it('delivers rich TICKET_REPORT (Solo Leveling Cap. 31 missing pages + ?ticket=) to Staff and restricts TICKET_MODERATION to ADMIN+MODERATOR', async () => {
    const outboxInserts: any[] = [];
    const seenRoleQueries: string[] = [];

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('FROM public.access_roles WHERE role IN')) {
        seenRoleQueries.push(sql);
        if (sql.includes('STAFF_SITE')) return { rows: [{ user_id: ADMIN_ID }, { user_id: MOD_ID }, { user_id: STAFF_ID }] };
        return { rows: [{ user_id: ADMIN_ID }, { user_id: MOD_ID }] };
      }
      if (sql.includes('FROM auth.users') || sql.includes('FROM public."user"')) {
        return { rows: [{ email: 'staff@gmail.com', name: 'Staff' }] };
      }
      if (sql.includes('INSERT INTO public.notifications')) {
        return { rows: [{ id: `notif-${outboxInserts.length + 1}` }] };
      }
      if (sql.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        outboxInserts.push({ subject: params[3], html: params[4], eventType: params[8], provider: params[9] });
        return { rows: [{ id: `out-${outboxInserts.length}` }] };
      }
      return { rows: [] };
    });

    const reportRes = await notifyStaffForReport({
      reason: 'Páginas faltando',
      details: 'Faltam as páginas 14 a 18.',
      targetTitle: 'Solo Leveling — Cap. 31',
      targetType: 'CHAPTER',
      reportId: REPORT_ID,
      workTitle: 'Solo Leveling',
      chapterDisplay: 'Cap. 31 — O Despertar',
      reporterName: 'leitor_atento',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } }
    });

    expect(reportRes).toHaveLength(3);
    expect(outboxInserts[0]).toMatchObject({
      eventType: 'TICKET_REPORT',
      provider: 'mailjet'
    });
    expect(outboxInserts[0].html).toContain('Solo Leveling');
    expect(outboxInserts[0].html).toContain('Cap. 31');
    expect(outboxInserts[0].html).toContain('Páginas faltando');
    expect(outboxInserts[0].html).toContain('leitor_atento');
    expect(outboxInserts[0].html).toContain(`/admin/tickets?tab=relatorios&amp;ticket=${REPORT_ID}`);

    outboxInserts.length = 0;
    const modRes = await notifyAdminsForModeration({
      reason: 'Assédio',
      targetType: 'USER',
      reportId: REPORT_ID,
      reporterName: 'leitor_atento',
      targetLabel: '@ofensor',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } }
    });
    expect(modRes).toHaveLength(2); // ADMIN + MODERATOR only, never STAFF_SITE
    expect(seenRoleQueries[1]).not.toContain('STAFF_SITE');
    expect(outboxInserts[0].html).toContain(`/admin/tickets?tab=moderacao&amp;ticket=${REPORT_ID}`);
  });

  it('activates STAFF_ROLE_UPDATED (Mailjet) & ACCOUNT_STATUS_CHANGED (Resend)', async () => {
    const outboxRows: any[] = [];
    mocks.withPostgresTransaction.mockImplementation(async (_env: any, fn: any) =>
      fn({
        query: vi.fn(async (sql: string) => {
          if (sql.includes('FROM public.members m')) {
            return { rows: [{ id: STAFF_ID, current_role: 'USER', suspended: false }] };
          }
          return { rows: [] };
        })
      })
    );
    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('FROM auth.users') || sql.includes('FROM public."user"')) {
        return { rows: [{ email: 'promoted@gmail.com', name: 'Novo Staff' }] };
      }
      if (sql.includes('INSERT INTO public.notifications')) {
        return { rows: [{ id: `notif-${outboxRows.length + 1}` }] };
      }
      if (sql.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        outboxRows.push({ eventType: params[8], provider: params[9], subject: params[3] });
        return { rows: [{ id: `out-${outboxRows.length}` }] };
      }
      return { rows: [] };
    });

    const roleRes = await setMemberSiteRoleAndAudit({
      actorId: ADMIN_ID,
      actorRole: 'ADMIN',
      targetUserId: STAFF_ID,
      requestedRole: 'STAFF_SITE',
      reason: 'Promoção editorial'
    });
    expect(roleRes).toEqual({ ok: true, role: 'STAFF_SITE' });

    const suspRes = await setMemberSuspensionAndAudit({
      actorId: ADMIN_ID,
      actorRole: 'ADMIN',
      targetUserId: STAFF_ID,
      suspended: true,
      reason: 'Revisão administrativa'
    });
    expect(suspRes).toEqual({ ok: true, suspended: true });

    expect(outboxRows.map((r) => [r.eventType, r.provider])).toEqual([
      ['STAFF_ROLE_UPDATED', 'mailjet'],
      ['ACCOUNT_STATUS_CHANGED', 'resend']
    ]);
  });

  it('enforces MURAL_POST anti-spam & is_pinned/AVISO RBAC, sending Sender emails only when leader publishes AVISO/IMPORTANTE without duplicating @mentions', async () => {
    const insertedPosts: any[] = [];
    const scanOutbox: any[] = [];
    let callerScanRole = 'MEMBER';

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('SELECT role FROM public.scan_members')) {
        return { rows: [{ role: callerScanRole }] };
      }
      if (sql.includes('INSERT INTO public.scan_mural_posts')) {
        const post = { id: `post-${insertedPosts.length + 1}`, is_pinned: params[5] };
        insertedPosts.push(post);
        return { rows: [post] };
      }
      if (sql.includes('FROM public.scan_members WHERE scan_id')) {
        return { rows: [{ user_id: ACTOR_ID }, { user_id: MEMBER_B }, { user_id: ADMIN_ID }] };
      }
      if (sql.includes('SELECT name, slug FROM public.scans')) {
        return { rows: [{ name: 'Obsidian Scan', slug: 'obsidian-scan' }] };
      }
      if (sql.includes('public.create_scan_notification_ysql')) {
        return { rows: [{ result: { notification_id: `sn-${scanOutbox.length + 1}`, idempotent: false } }] };
      }
      if (sql.includes('FROM auth.users') || sql.includes('FROM public."user"')) {
        return { rows: [{ email: 'member@gmail.com', name: 'Membro' }] };
      }
      if (sql.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        scanOutbox.push({ recipientId: params[1], eventType: params[8], provider: params[9] });
        return { rows: [{ id: `so-${scanOutbox.length}` }] };
      }
      return { rows: [] };
    });

    // 1. Regular member tries GERAL + sneaky is_pinned='true' OR AVISO -> RBAC blocks with 403 and sends ZERO emails
    const sneakyPinFd = new FormData();
    sneakyPinFd.set('scan_id', SCAN_ID);
    sneakyPinFd.set('title', 'Bom dia equipe');
    sneakyPinFd.set('content', 'Tentando fixar');
    sneakyPinFd.set('post_type', 'GERAL');
    sneakyPinFd.set('is_pinned', 'true');
    const rPinBlocked: any = await scanActions.createMuralPost({
      request: new Request('http://localhost/scan', { method: 'POST', body: sneakyPinFd }),
      locals: { user: { id: ACTOR_ID }, role: 'USER' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } }
    } as any);
    expect(rPinBlocked?.status).toBe(403);
    expect(insertedPosts).toHaveLength(0);

    // 2. Regular member posts unpinned GERAL -> succeeds with is_pinned=false and ZERO emails
    const casualFd = new FormData();
    casualFd.set('scan_id', SCAN_ID);
    casualFd.set('title', 'Bom dia equipe');
    casualFd.set('content', 'Passando para dar oi');
    casualFd.set('post_type', 'GERAL');
    const rCasual = await scanActions.createMuralPost({
      request: new Request('http://localhost/scan', { method: 'POST', body: casualFd }),
      locals: { user: { id: ACTOR_ID }, role: 'USER' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } }
    } as any);
    expect(rCasual).toMatchObject({ success: true });
    expect(insertedPosts[0].is_pinned).toBe(false);
    expect(scanOutbox).toHaveLength(0);

    // 3. Regular member tries AVISO -> RBAC blocks with 403 and sends ZERO emails
    const memberAvisoFd = new FormData();
    memberAvisoFd.set('scan_id', SCAN_ID);
    memberAvisoFd.set('title', 'Aviso não autorizado');
    memberAvisoFd.set('content', 'Sem permissão de liderança.');
    memberAvisoFd.set('post_type', 'AVISO');
    const rAvisoBlocked: any = await scanActions.createMuralPost({
      request: new Request('http://localhost/scan', { method: 'POST', body: memberAvisoFd }),
      locals: { user: { id: ACTOR_ID }, role: 'USER' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } }
    } as any);
    expect(rAvisoBlocked?.status).toBe(403);
    expect(scanOutbox).toHaveLength(0);

    // 4. Scan ADMIN posts AVISO where ADMIN_ID was already directly @mentioned -> MURAL_POST email ONLY goes to MEMBER_B (deduped!)
    callerScanRole = 'ADMIN';
    mocks.dispatchScanMentions.mockResolvedValueOnce({ count: 1, notifiedUserIds: [ADMIN_ID] });
    const avisoFd = new FormData();
    avisoFd.set('scan_id', SCAN_ID);
    avisoFd.set('title', 'Nova regra de QC');
    avisoFd.set('content', '@admin favor validar o padrão de fonte.');
    avisoFd.set('post_type', 'AVISO');
    await scanActions.createMuralPost({
      request: new Request('http://localhost/scan', { method: 'POST', body: avisoFd }),
      locals: { user: { id: ACTOR_ID }, role: 'USER' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } }
    } as any);
    expect(scanOutbox).toEqual([{ recipientId: MEMBER_B, eventType: 'MURAL_POST', provider: 'mailjet' }]);
  });

  it('wires DEADLINE_WARNING (D+0..D+3 smart windows) and STAGE_UNCLAIMED_REMINDER (OWNER+ADMIN+MANAGER)', async () => {
    const nowMs = Date.UTC(2026, 11, 6, 18, 0, 0);
    const outbox: any[] = [];

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('FROM public.scan_chapter_stages scs') && sql.includes("scs.status IN ('CLAIMED', 'IN_PROGRESS', 'REWORK')")) {
        return {
          rows: [
            // D+0 stage (12h span, 8h remaining -> outside 6h window -> skipped)
            {
              id: 'stage-d0-early',
              scan_id: SCAN_ID,
              assigned_to: MEMBER_B,
              due_at: new Date(nowMs + 8 * 3600_000).toISOString(),
              claimed_at: new Date(nowMs - 4 * 3600_000).toISOString(),
              scan_name: 'Obsidian',
              chapter_number: 10,
              work_title: 'Solo Leveling',
              stage_name: 'Tradução'
            },
            // D+2 stage (48h span, 10h remaining -> inside 24h window -> warned!)
            {
              id: 'stage-d2-warn',
              scan_id: SCAN_ID,
              assigned_to: MEMBER_B,
              due_at: new Date(nowMs + 10 * 3600_000).toISOString(),
              claimed_at: new Date(nowMs - 38 * 3600_000).toISOString(),
              scan_name: 'Obsidian',
              chapter_number: 11,
              work_title: 'Solo Leveling',
              stage_name: 'Typeset'
            }
          ]
        };
      }
      if (sql.includes("scs.status = 'AVAILABLE'") && sql.includes('scs.assigned_to IS NULL')) {
        return {
          rows: [
            {
              id: 'stage-unclaimed-1',
              scan_id: SCAN_ID,
              scan_name: 'Obsidian',
              chapter_number: 12,
              chapter_status: 'IN_PROGRESS',
              work_title: 'Solo Leveling',
              stage_name: 'Clean/Redraw'
            }
          ]
        };
      }
      if (sql.includes("role IN ('OWNER', 'ADMIN', 'MANAGER')")) {
        return { rows: [{ user_id: ADMIN_ID }] };
      }
      if (sql.includes('INSERT INTO public.notifications')) {
        return { rows: [{ id: `n-${outbox.length + 1}` }] };
      }
      if (sql.includes('FROM auth.users') || sql.includes('FROM public."user"')) {
        return { rows: [{ email: 'team@gmail.com', name: 'Equipe' }] };
      }
      if (sql.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        outbox.push({ eventType: params[8], provider: params[9] });
        return { rows: [{ id: `o-${outbox.length}` }] };
      }
      return { rows: [] };
    });

    const dw = await dispatchDeadlineWarnings({ nowMs, platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } } });
    expect(dw).toEqual({ scanned: 2, reminded: 1 });

    const ur = await dispatchUnclaimedStageReminders({ nowMs, platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } } });
    expect(ur).toEqual({ scanned: 1, reminded: 1 });

    expect(outbox).toEqual([
      { eventType: 'DEADLINE_WARNING', provider: 'sendpulse' },
      { eventType: 'STAGE_UNCLAIMED_REMINDER', provider: 'sendpulse' }
    ]);
  });
});
