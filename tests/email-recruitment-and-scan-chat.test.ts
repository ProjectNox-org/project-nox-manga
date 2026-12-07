import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(),
  sendBrevoEmail: vi.fn()
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  yugabyteQuery: mocks.executePostgresSql,
  withPostgresReadSession: vi.fn((_env: any, fn: any) => fn(_env))
}));

vi.mock('$lib/server/brevo', () => ({
  sendBrevoEmail: mocks.sendBrevoEmail
}));

vi.mock('$env/dynamic/private', () => ({
  env: {}
}));

import { generateEmailHtml } from '../src/lib/server/email-templates';
import { buildAccountEmailNoticeHtml, buildAccountEmailNoticeText, maskEmail } from '../src/lib/server/account-email-outbox';
import { isReaderActivityEmailDisabled } from '../src/lib/server/notifications';
import { dispatchScanMentions } from '../src/lib/server/scan-mentions';
import { createScanNotification } from '../src/lib/server/scan-notifications';
import { actions as slugActions } from '../src/routes/scans/[slug]/+page.server';
import { actions as scanActions } from '../src/routes/scan/+page.server';
import { GET as getScanChat } from '../src/routes/api/scan/chat/+server';

const SCAN_ID = '11111111-1111-4111-8111-111111111111';
const OPENING_ID = '22222222-2222-4222-8222-222222222222';
const APP_ID = '33333333-3333-4333-8333-333333333333';
const APPLICANT_ID = '44444444-4444-4444-8444-444444444444';
const LEADER_ID = '55555555-5555-4555-8555-555555555555';
const AUTHOR_ID = '66666666-6666-4666-8666-666666666666';
const TYPER_ID = '77777777-7777-4777-8777-777777777777';
const TRANSLATOR_ID = '88888888-8888-4888-8888-888888888888';
const OUTSIDER_ID = '99999999-9999-4999-8999-999999999999';
const CHANNEL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MSG_PARENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MSG_REPLY_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('Recruitment & internal scan chat emails + visual standardization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendBrevoEmail.mockResolvedValue({ success: true, status: 201, messageId: 'brevo-ok-1' });
  });

  it('sends APPLICATION_RECEIVED to candidate (awaiting evaluation) and preserves APPLICATION to leaders', async () => {
    const notifications: any[] = [];
    const scanNotifications: any[] = [];
    const outbox: any[] = [];
    const seenDedupe = new Set<string>();

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      if (q.includes('apply_for_scan_opening_ysql')) {
        return {
          rows: [
            {
              result: {
                success: true,
                application_id: APP_ID,
                scan_id: SCAN_ID,
                scan_name: 'Obsidian Scan',
                opening_title: 'Typesetter Pleno',
                position_name: 'Typesetter',
                leader_ids: [LEADER_ID]
              }
            }
          ]
        };
      }
      if (q.includes('SELECT public.create_scan_notification_ysql')) {
        const key = `${params[1]}:${params[7]}`;
        if (seenDedupe.has(key)) {
          return { rows: [{ result: { success: true, idempotent: true, notification_id: null } }] };
        }
        seenDedupe.add(key);
        const id = `sn-${scanNotifications.length + 1}`;
        scanNotifications.push({ id, type: params[3], title: params[4], userId: params[1] });
        return { rows: [{ result: { success: true, idempotent: false, notification_id: id } }] };
      }
      if (q.includes('INSERT INTO public.notifications')) {
        const key = `${params[0]}:${params[7]}`;
        if (seenDedupe.has(key)) return { rows: [] };
        seenDedupe.add(key);
        const id = `n-${notifications.length + 1}`;
        notifications.push({ id, type: params[3], title: params[4], body: params[5], userId: params[0] });
        return { rows: [{ id }] };
      }
      if (q.includes('FROM auth.users') || q.includes('FROM public."user"')) {
        return { rows: [{ email: `${params[0]}@nox.test`, name: 'Pessoa Nox' }] };
      }
      if (q.includes('FROM public.members')) {
        return { rows: [{ display_name: 'Candidato', username: 'candidato' }] };
      }
      if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        const id = `out-${outbox.length + 1}`;
        outbox.push({ id, recipientEmail: params[2], subject: params[3], html: params[4], text: params[5], idempotencyKey: params[params.length - 1] });
        return { rows: [{ id }] };
      }
      return { rows: [] };
    });

    const fd = new FormData();
    fd.set('opening_id', OPENING_ID);
    fd.set('experience', '2 anos');
    fd.set('availability', 'Noites');
    fd.set('presentation', 'Adoro typeset');

    const res: any = await slugActions.apply({
      request: new Request('https://projectnox.org/scans/obsidian', { method: 'POST', body: fd }),
      locals: { user: { id: APPLICANT_ID, email: 'cand@nox.test' }, role: 'USER', authState: 'authenticated' },
      params: { slug: 'obsidian' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);

    expect(res.success).toBe(true);
    expect(scanNotifications.some((n) => n.userId === LEADER_ID && n.type === 'APPLICATION')).toBe(true);
    expect(notifications.some((n) => n.userId === APPLICANT_ID && n.type === 'APPLICATION_RECEIVED')).toBe(true);

    const candidateMail = outbox.find((o) => o.recipientEmail === `${APPLICANT_ID}@nox.test`);
    expect(candidateMail).toBeTruthy();
    expect(candidateMail.subject).toContain('Inscrição recebida');
    expect(candidateMail.subject).toContain('Obsidian Scan');
    expect(candidateMail.html).toContain('Typesetter');
    expect(candidateMail.html).toContain('aguardando avaliação');
    expect(candidateMail.html).not.toContain('aprovada');
    expect(candidateMail.html).toContain('/scans/obsidian');
  });

  it('sends APPLICATION_APPROVED exactly once on approval, welcomes applicant, and skips email on UNDER_REVIEW', async () => {
    const outbox: any[] = [];
    const seenDedupe = new Set<string>();

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      if (q.includes('review_scan_application_ysql')) {
        const action = params[3];
        return {
          rows: [
            {
              result: {
                success: true,
                status: action === 'APPROVE' ? 'APPROVED' : action === 'REJECT' ? 'REJECTED' : 'UNDER_REVIEW',
                added_to_team: action === 'APPROVE',
                application_id: APP_ID,
                applicant_id: APPLICANT_ID,
                scan_id: SCAN_ID,
                scan_name: 'Obsidian Scan',
                opening_title: 'Typesetter Pleno'
              }
            }
          ]
        };
      }
      if (q.includes('FROM public.scan_applications a') && q.includes('JOIN public.scan_positions p')) {
        return { rows: [{ position_name: 'Typesetter' }] };
      }
      if (q.includes('SELECT public.create_scan_notification_ysql')) {
        const key = `${params[1]}:${params[7]}`;
        if (seenDedupe.has(key)) {
          return { rows: [{ result: { success: true, idempotent: true, notification_id: null } }] };
        }
        seenDedupe.add(key);
        return { rows: [{ result: { success: true, idempotent: false, notification_id: `sn-${seenDedupe.size}` } }] };
      }
      if (q.includes('FROM auth.users')) {
        return { rows: [{ email: 'candidato@nox.test' }] };
      }
      if (q.includes('FROM public.members')) {
        return { rows: [{ display_name: 'Membro', username: 'membro' }] };
      }
      if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        const id = `out-${outbox.length + 1}`;
        outbox.push({ id, email: params[2], subject: params[3], html: params[4], text: params[5] });
        return { rows: [{ id }] };
      }
      return { rows: [] };
    });

    // 1. UNDER_REVIEW creates in-app notification only, zero emails
    const reviewFd = new FormData();
    reviewFd.set('application_id', APP_ID);
    reviewFd.set('action', 'UNDER_REVIEW');
    await scanActions.reviewApplication({
      request: new Request('https://projectnox.org/scan', { method: 'POST', body: reviewFd }),
      locals: { user: { id: LEADER_ID }, role: 'USER', authState: 'authenticated' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);
    expect(outbox).toHaveLength(0);

    // 2. APPROVE sends welcome email with scan name, approved role, and team panel link
    const approveFd = new FormData();
    approveFd.set('application_id', APP_ID);
    approveFd.set('action', 'APPROVE');
    approveFd.set('add_to_team', 'true');
    await scanActions.reviewApplication({
      request: new Request('https://projectnox.org/scan', { method: 'POST', body: approveFd }),
      locals: { user: { id: LEADER_ID }, role: 'USER', authState: 'authenticated' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);

    expect(outbox).toHaveLength(1);
    expect(outbox[0].subject).toContain('aprovada');
    expect(outbox[0].html).toContain('Obsidian Scan');
    expect(outbox[0].html).toContain('Typesetter');
    expect(outbox[0].html).toContain('bem-vindo');
    expect(outbox[0].html).toContain(`/scan?id=${SCAN_ID}`);

    // 3. Replaying approval under deterministic dedupeKey emits zero duplicate email
    await scanActions.reviewApplication({
      request: new Request('https://projectnox.org/scan', { method: 'POST', body: approveFd }),
      locals: { user: { id: LEADER_ID }, role: 'USER', authState: 'authenticated' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);
    expect(outbox).toHaveLength(1);
  });

  it('emails direct chat @mention & direct REPLY_CHAT without duplicating when combined, and blocks non-members', async () => {
    const outbox: any[] = [];
    const scanNotifs: any[] = [];
    const seenDedupe = new Set<string>();

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      if (q.includes('FROM public.scan_channels channel')) {
        return {
          rows: [
            {
              scan_id: SCAN_ID,
              name: 'typeset',
              type: 'TEXT',
              is_private: false,
              allowed_roles: ['OWNER', 'ADMIN', 'UPLOADER', 'MEMBER'],
              member_role: 'MEMBER'
            }
          ]
        };
      }
      if (q.includes('INSERT INTO public.scan_messages')) {
        return { rows: [{ id: MSG_REPLY_ID, scan_id: SCAN_ID, channel_id: CHANNEL_ID, user_id: TRANSLATOR_ID }] };
      }
      if (q.includes('FROM public.scans WHERE id')) {
        return { rows: [{ name: 'Obsidian Scan' }] };
      }
      if (q.includes('SELECT user_id, content FROM public.scan_messages')) {
        return { rows: [{ user_id: TYPER_ID, content: 'Página 14 precisa de ajuste' }] };
      }
      if (q.includes('SELECT user_id FROM public.scan_members') && q.includes('user_id = $2')) {
        const uid = params[1];
        return { rows: uid === OUTSIDER_ID ? [] : [{ user_id: uid }] };
      }
      if (q.includes('SELECT user_id FROM public.scan_members') && q.includes('ANY($2::uuid[])')) {
        const list = (params[1] as string[]) || [];
        return { rows: list.filter((u) => u !== OUTSIDER_ID).map((u) => ({ user_id: u })) };
      }
      if (q.includes('FROM public.scan_members sm')) {
        // Author mentioned @typer (also reply target), @outsider (removed/non-member), and @revisor (valid direct mention)
        return {
          rows: [
            { user_id: TYPER_ID, username: 'typer', role_id: null, mention_type: 'USER', label: 'typer' },
            { user_id: OUTSIDER_ID, username: 'outsider', role_id: null, mention_type: 'USER', label: 'outsider' }
          ]
        };
      }
      if (q.includes('FROM public.scan_channels WHERE id=$1')) {
        return { rows: [{ is_private: false, name: 'typeset' }] };
      }
      if (q.includes('SELECT count(*)::int AS cnt') && q.includes('scan_email_outbox_ysql')) {
        return { rows: [{ cnt: 0 }] };
      }
      if (q.includes('SELECT public.create_scan_notification_ysql')) {
        const key = `${params[1]}:${params[7]}`;
        if (seenDedupe.has(key)) return { rows: [{ result: { success: true, idempotent: true, notification_id: null } }] };
        seenDedupe.add(key);
        const id = `sn-${scanNotifs.length + 1}`;
        scanNotifs.push({ id, recipient: params[1], type: params[3] });
        return { rows: [{ result: { success: true, idempotent: false, notification_id: id } }] };
      }
      if (q.includes('FROM public.members WHERE id')) {
        const names: Record<string, string> = {
          [TYPER_ID]: 'TyperJoao',
          [TRANSLATOR_ID]: 'TradutorAna',
          [AUTHOR_ID]: 'Autor'
        };
        return { rows: [{ display_name: names[params[0]] || 'Membro', username: 'user' }] };
      }
      if (q.includes('FROM auth.users WHERE id')) {
        return { rows: [{ email: `${params[0]}@scan.test` }] };
      }
      if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        const id = `out-${outbox.length + 1}`;
        outbox.push({ id, recipient: params[1], email: params[2], subject: params[3], html: params[4], text: params[5] });
        return { rows: [{ id }] };
      }
      return { rows: [] };
    });

    // Case A: Translator replies directly to Typer AND mentions @typer + @outsider in the same message
    const fd = new FormData();
    fd.set('channelId', CHANNEL_ID);
    fd.set('replyToId', MSG_PARENT_ID);
    fd.set('content', 'Ei @typer e @outsider, subi a revisão da página 14!');

    await scanActions.postMessage({
      request: new Request('https://projectnox.org/scan', { method: 'POST', body: fd }),
      locals: { user: { id: TRANSLATOR_ID }, role: 'USER', authState: 'authenticated' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);

    // Typer receives exactly 1 notification & 1 email (explicit @mention wins under Responder != Mencionar; no duplicate from REPLY_CHAT); Outsider receives ZERO.
    expect(outbox).toHaveLength(1);
    expect(outbox[0].recipient).toBe(TYPER_ID);
    expect(outbox[0].subject).toContain('mencionou você no chat');
    expect(outbox[0].html).toContain('Obsidian Scan');
    expect(outbox[0].html).toContain('#typeset');
    expect(outbox[0].html).toContain(`#msg-${MSG_REPLY_ID}`);
    expect(outbox.some((o) => o.recipient === OUTSIDER_ID)).toBe(false);

    // Case A2: Plain reply WITHOUT @mention notifies in-app ONLY (0 e-mails — Responder != Mencionar)
    outbox.length = 0;
    const plainFd = new FormData();
    plainFd.set('channelId', CHANNEL_ID);
    plainFd.set('replyToId', MSG_PARENT_ID);
    plainFd.set('content', 'Combinado sem mencionar ninguém diretamente.');
    await scanActions.postMessage({
      request: new Request('https://projectnox.org/scan', { method: 'POST', body: plainFd }),
      locals: { user: { id: TRANSLATOR_ID }, role: 'USER', authState: 'authenticated' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);
    expect(outbox).toHaveLength(0);

    // Case B: Direct chat @mention to active member triggers MENTION email; Mural mention skips email; self mention skipped
    outbox.length = 0;
    const mentionRes = await dispatchScanMentions({
      text: 'Olha @typer e @autor',
      messageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      scanId: SCAN_ID,
      scanName: 'Obsidian Scan',
      channelId: CHANNEL_ID,
      channelName: 'typeset',
      authorId: TRANSLATOR_ID,
      deepLink: `/scan?id=${SCAN_ID}&tab=chat&channelId=${CHANNEL_ID}#msg-2`,
      contextType: 'CHAT',
      mentionsData: [{ type: 'USER', id: TYPER_ID, label: '@typer' }, { type: 'USER', id: TRANSLATOR_ID, label: '@self' }],
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });
    expect(mentionRes.notifiedUserIds).toEqual([TYPER_ID]);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].subject).toContain('mencionou você no chat');

    // Case C: Burst cap stops >3 chat emails in 5 minutes while preserving in-app notification & never throttling pipeline STAGE_READY
    outbox.length = 0;
    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      if (q.includes('SELECT count(*)::int AS cnt') && q.includes('scan_email_outbox_ysql')) {
        return { rows: [{ cnt: 3 }] };
      }
      if (q.includes('SELECT public.create_scan_notification_ysql')) {
        return { rows: [{ result: { success: true, idempotent: false, notification_id: 'sn-burst-1' } }] };
      }
      if (q.includes('FROM public.members WHERE id')) return { rows: [{ display_name: 'Typer', username: 'typer' }] };
      if (q.includes('FROM auth.users WHERE id')) return { rows: [{ email: 'typer@scan.test' }] };
      if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        outbox.push({ id: `out-${outbox.length + 1}`, subject: params[3] });
        return { rows: [{ id: `out-${outbox.length}` }] };
      }
      return { rows: [] };
    });

    const cappedChat = await createScanNotification({
      recipientUserId: TYPER_ID,
      actorUserId: TRANSLATOR_ID,
      type: 'REPLY_CHAT',
      title: 'Nova resposta',
      body: 'Mais uma mensagem rápida',
      deepLink: `/scan?id=${SCAN_ID}&tab=chat`,
      scanId: SCAN_ID,
      dedupeKey: 'chat-burst-4',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });
    expect(cappedChat.notificationId).toBe('sn-burst-1');
    expect(cappedChat.emailQueued).toBe(false);
    expect(outbox).toHaveLength(0);

    const pipelineStage = await createScanNotification({
      recipientUserId: TYPER_ID,
      actorUserId: TRANSLATOR_ID,
      type: 'STAGE_READY',
      title: 'Typeset liberado',
      body: 'Capítulo pronto para typeset.',
      deepLink: `/scan?id=${SCAN_ID}&tab=pipeline`,
      scanId: SCAN_ID,
      dedupeKey: 'pipeline-never-throttled-1',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });
    expect(pipelineStage.emailQueued).toBe(true);
    expect(outbox).toHaveLength(1);
  });

  it('standardizes visual identity across account email change notice and operational footers', () => {
    const html = buildAccountEmailNoticeHtml(maskEmail('novaconta@projectnox.org'));
    expect(html.length).toBeLessThanOrEqual(2048);
    expect(html).toContain('https://projectnox.org/brand/nox-logo-email.png');
    expect(html).toContain('PROJECT');
    expect(html).toContain('NOX');
    expect(html).toContain('ALERTA DE SEGURANÇA');
    expect(html).toContain('n***@projectnox.org');
    expect(buildAccountEmailNoticeText(maskEmail('novaconta@projectnox.org'))).toContain('n***@projectnox.org');

    const op = generateEmailHtml({
      type: 'STAGE_READY',
      title: 'Etapa Typeset pronta',
      body: 'O capítulo #10 aguarda typeset.',
      deepLink: '/scan?id=1'
    });
    expect(op.html).toContain('Comunicação operacional da equipe e plataforma');
    expect(op.html).not.toContain('Gerenciar preferências de notificação');
  });

  it('enforces private channel allowed_roles on postMessage, mentions, REPLY_CHAT, and GET /api/scan/chat', async () => {
    const outbox: any[] = [];
    const scanNotifs: any[] = [];

    // 1. MEMBER blocked from posting in private channel allowed only for OWNER/ADMIN
    mocks.executePostgresSql.mockImplementation(async (sql: string) => {
      const q = String(sql);
      if (q.includes('FROM public.scan_channels channel')) {
        return {
          rows: [
            {
              scan_id: SCAN_ID,
              name: 'staff-privado',
              type: 'TEXT',
              is_private: true,
              allowed_roles: ['OWNER', 'ADMIN'],
              member_role: 'MEMBER'
            }
          ]
        };
      }
      return { rows: [] };
    });

    const denyFd = new FormData();
    denyFd.set('channelId', CHANNEL_ID);
    denyFd.set('content', 'Tentando postar em canal privado');
    const denyRes: any = await scanActions.postMessage({
      request: new Request('https://projectnox.org/scan', { method: 'POST', body: denyFd }),
      locals: { user: { id: TYPER_ID }, role: 'USER', authState: 'authenticated' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);
    expect(denyRes?.status).toBe(403);

    // 2. ADMIN replies to a parent message authored by MEMBER (no longer allowed in private channel) and mentions both MEMBER and ADMIN -> only ADMIN notified/emailed
    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      if (q.includes('FROM public.scan_channels channel')) {
        return {
          rows: [
            {
              scan_id: SCAN_ID,
              name: 'staff-privado',
              type: 'TEXT',
              is_private: true,
              allowed_roles: ['OWNER', 'ADMIN'],
              member_role: 'ADMIN'
            }
          ]
        };
      }
      if (q.includes('INSERT INTO public.scan_messages')) {
        return { rows: [{ id: MSG_REPLY_ID, scan_id: SCAN_ID, channel_id: CHANNEL_ID, user_id: LEADER_ID }] };
      }
      if (q.includes('FROM public.scans WHERE id')) {
        return { rows: [{ name: 'Obsidian Scan' }] };
      }
      if (q.includes('SELECT user_id, content FROM public.scan_messages')) {
        return { rows: [{ user_id: TYPER_ID, content: 'Mensagem antiga antes do canal fechar' }] };
      }
      if (q.includes('SELECT user_id FROM public.scan_members') && q.includes('user_id = $2') && q.includes('ANY($3::text[])')) {
        const uid = params[1];
        const roles = params[2] as string[];
        // TYPER_ID is MEMBER (not in OWNER/ADMIN); TRANSLATOR_ID is ADMIN
        const userRole = uid === TYPER_ID ? 'MEMBER' : 'ADMIN';
        return { rows: roles.includes(userRole) ? [{ user_id: uid }] : [] };
      }
      if ((q.includes('FROM public.scan_members') && q.includes('ANY($2::uuid[])') && q.includes('ANY($3::text[])'))) {
        const ids = params[1] as string[];
        const roles = params[2] as string[];
        return {
          rows: ids
            .filter((u) => {
              const r = u === TYPER_ID ? 'MEMBER' : 'ADMIN';
              return roles.includes(r);
            })
            .map((u) => ({ user_id: u }))
        };
      }
      if (q.includes('SELECT user_id FROM public.scan_members') && q.includes('ANY($2::uuid[])')) {
        return { rows: ((params[1] as string[]) || []).map((u) => ({ user_id: u })) };
      }
      if (q.includes('FROM public.scan_channels WHERE id=$1')) {
        return { rows: [{ is_private: true, allowed_roles: ['OWNER', 'ADMIN'], name: 'staff-privado' }] };
      }
      if (q.includes('SELECT count(*)::int AS cnt') && q.includes('scan_email_outbox_ysql')) {
        return { rows: [{ cnt: 0 }] };
      }
      if (q.includes('SELECT public.create_scan_notification_ysql')) {
        const id = `sn-priv-${scanNotifs.length + 1}`;
        scanNotifs.push({ id, recipient: params[1], type: params[3] });
        return { rows: [{ result: { success: true, idempotent: false, notification_id: id } }] };
      }
      if (q.includes('FROM public.members WHERE id')) return { rows: [{ display_name: 'Admin', username: 'admin' }] };
      if (q.includes('FROM auth.users WHERE id')) return { rows: [{ email: `${params[0]}@scan.test` }] };
      if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        outbox.push({ recipient: params[1], idempotencyKey: params[params.length - 1] });
        return { rows: [{ id: `out-${outbox.length}` }] };
      }
      return { rows: [] };
    });

    const allowFd = new FormData();
    allowFd.set('channelId', CHANNEL_ID);
    allowFd.set('replyToId', MSG_PARENT_ID);
    allowFd.set('content', 'Aviso restrito @tradutor @typer');
    allowFd.set(
      'mentionsData',
      JSON.stringify([
        { type: 'USER', id: TRANSLATOR_ID, label: '@tradutor' },
        { type: 'USER', id: TYPER_ID, label: '@typer' }
      ])
    );

    const allowRes: any = await scanActions.postMessage({
      request: new Request('https://projectnox.org/scan', { method: 'POST', body: allowFd }),
      locals: { user: { id: LEADER_ID }, role: 'USER', authState: 'authenticated' },
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    } as any);
    expect(allowRes.success).toBe(true);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].recipient).toBe(TRANSLATOR_ID);
    expect(scanNotifs.some((n) => n.recipient === TYPER_ID)).toBe(false);

    // 3. GET /api/scan/chat hides private channels & their messages from MEMBER, exposes to OWNER
    const publicChId = '10101010-1010-4101-8101-101010101010';
    const privateChId = '20202020-2020-4202-8202-202020202020';
    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      if (q.includes('SELECT role FROM public.scan_members')) {
        return { rows: [{ role: params[1] === LEADER_ID ? 'OWNER' : 'MEMBER' }] };
      }
      if (q.includes('FROM public.scan_channels channel')) {
        return {
          rows: [
            { id: publicChId, name: 'geral', is_private: false, allowed_roles: ['OWNER', 'ADMIN', 'UPLOADER', 'MEMBER'] },
            { id: privateChId, name: 'admin-only', is_private: true, allowed_roles: ['OWNER', 'ADMIN'] }
          ]
        };
      }
      if (q.includes('WITH recent_messages AS')) {
        return {
          rows: [
            { id: 'm1', channel_id: publicChId, content: 'Oi geral' },
            { id: 'm2', channel_id: privateChId, content: 'Segredo admin' }
          ]
        };
      }
      if (q.includes('FROM public.scan_channel_read_states_ysql')) return { rows: [] };
      return { rows: [] };
    });

    const memberResp = await getScanChat({
      locals: { user: { id: TYPER_ID }, role: 'USER' },
      url: new URL(`https://projectnox.org/api/scan/chat?scan_id=${SCAN_ID}`),
      platform: { env: {} }
    } as any);
    const memberBody = await memberResp.json();
    expect(memberBody.channels.map((c: any) => c.id)).toEqual([publicChId]);
    expect(memberBody.messages.map((m: any) => m.id)).toEqual(['m1']);

    const ownerResp = await getScanChat({
      locals: { user: { id: LEADER_ID }, role: 'USER' },
      url: new URL(`https://projectnox.org/api/scan/chat?scan_id=${SCAN_ID}`),
      platform: { env: {} }
    } as any);
    const ownerBody = await ownerResp.json();
    expect(ownerBody.channels.map((c: any) => c.id)).toEqual([publicChId, privateChId]);
    expect(ownerBody.messages.map((m: any) => m.id)).toEqual(['m1', 'm2']);
  });

  it('preserves exact event types in scan_notifications and restricts chat classification/rate-limit rules', async () => {
    const persistedTypes: string[] = [];
    const seenQueries: string[] = [];
    const outboxKeys: string[] = [];

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      seenQueries.push(q);
      if (q.includes('SELECT count(*)::int AS cnt')) return { rows: [{ cnt: 0 }] };
      if (q.includes('SELECT public.create_scan_notification_ysql')) {
        persistedTypes.push(params[3]);
        return { rows: [{ result: { success: true, idempotent: false, notification_id: `sn-${persistedTypes.length}` } }] };
      }
      if (q.includes('FROM public.members WHERE id')) return { rows: [{ display_name: 'Nox', username: 'nox' }] };
      if (q.includes('FROM auth.users WHERE id')) return { rows: [{ email: 'nox@scan.test' }] };
      if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        outboxKeys.push(params[7]);
        return { rows: [{ id: `out-${outboxKeys.length}` }] };
      }
      return { rows: [] };
    });

    await createScanNotification({
      recipientUserId: TYPER_ID,
      actorUserId: TRANSLATOR_ID,
      type: 'MENTION',
      eventCategory: 'CHAT',
      title: 'Mencionou você em #geral',
      body: 'Tudo pronto!',
      deepLink: `/scan?id=${SCAN_ID}&tab=chat`,
      scanId: SCAN_ID,
      dedupeKey: 'cls-mention-1',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });

    await createScanNotification({
      recipientUserId: TYPER_ID,
      actorUserId: TRANSLATOR_ID,
      type: 'REPLY_CHAT',
      eventCategory: 'CHAT',
      title: 'Respondeu sua mensagem em #geral',
      body: 'Recebido!',
      deepLink: `/scan?id=${SCAN_ID}&tab=chat`,
      scanId: SCAN_ID,
      dedupeKey: 'cls-reply-inapp-only',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });

    await createScanNotification({
      recipientUserId: TYPER_ID,
      actorUserId: TRANSLATOR_ID,
      type: 'APPLICATION_RECEIVED',
      eventCategory: 'RECRUITMENT',
      title: 'Candidatura recebida',
      body: 'Recebida com sucesso.',
      deepLink: '/scans/obsidian',
      scanId: SCAN_ID,
      dedupeKey: 'cls-app-rec-1',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });

    await createScanNotification({
      recipientUserId: TYPER_ID,
      actorUserId: TRANSLATOR_ID,
      type: 'APPLICATION_APPROVED',
      eventCategory: 'RECRUITMENT',
      title: 'Candidatura aprovada!',
      body: 'Bem-vindo à equipe.',
      deepLink: `/scan?id=${SCAN_ID}`,
      scanId: SCAN_ID,
      dedupeKey: 'cls-app-ok-1',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });

    expect(persistedTypes).toEqual(['MENTION', 'REPLY_CHAT', 'APPLICATION_RECEIVED', 'APPLICATION_APPROVED']);
    expect(outboxKeys).toEqual(['email:chat:sn-1', 'email:sn-3', 'email:sn-4']);
    const burstQueries = seenQueries.filter((q) => q.includes('SELECT count(*)::int AS cnt'));
    expect(burstQueries).toHaveLength(1);
    expect(burstQueries[0]).not.toContain("subject ILIKE '%chat%'");

    expect(isReaderActivityEmailDisabled('REPLY_CHAT')).toBe(true);
    expect(isReaderActivityEmailDisabled('REPLY_CHAT', { scanId: SCAN_ID })).toBe(true);
    expect(isReaderActivityEmailDisabled('MENTION', { scanId: SCAN_ID })).toBe(false);
    expect(isReaderActivityEmailDisabled('MENTION', { scanId: SCAN_ID, entityType: 'COMMENT' })).toBe(true);
  });
});
