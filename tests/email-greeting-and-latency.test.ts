import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeYugabyteSql: vi.fn(),
  withYugabyteTransaction: vi.fn(),
  sendBrevoEmail: vi.fn(),
  sendSendPulseEmail: vi.fn(),
  checkAuthRateLimit: vi.fn(),
  checkEmailChangeAbuse: vi.fn()
}));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: mocks.executeYugabyteSql,
  withYugabyteTransaction: mocks.withYugabyteTransaction
}));

vi.mock('$lib/server/brevo', () => ({
  sendBrevoEmail: mocks.sendBrevoEmail
}));

vi.mock('$lib/server/providers/sendpulse', () => ({
  sendSendPulseEmail: mocks.sendSendPulseEmail
}));

vi.mock('$lib/server/auth-rate-limit', () => ({
  checkAuthRateLimit: mocks.checkAuthRateLimit
}));

vi.mock('$lib/server/auth-abuse-limit', () => ({
  checkEmailChangeAbuse: mocks.checkEmailChangeAbuse
}));

vi.mock('$env/dynamic/private', () => ({
  env: {
    AUTH_SECRET: 'test-auth-secret-minimum-32-chars-long-value'
  }
}));

import { generateEmailHtml } from '../src/lib/server/email-templates';
import {
  clearRecipientContactCache,
  formatRecipientGreetingName,
  invalidateRecipientContactCache,
  resolveRecipientContact
} from '../src/lib/server/recipient-identity';
import {
  canDispatchOutboxImmediately,
  createNotification,
  scheduleImmediateOutboxTask
} from '../src/lib/server/notifications';
import { actions as authActions } from '../src/routes/[auth=auth]/+page.server';
import { actions as meActions } from '../src/routes/me/+page.server';

const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';
const USER_3 = '33333333-3333-4333-8333-333333333333';

describe('Personalized recipient greetings and immediate Node outbox dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRecipientContactCache();
    mocks.sendBrevoEmail.mockResolvedValue({ success: true, status: 201, messageId: '<ok@brevo>' });
    mocks.sendSendPulseEmail.mockResolvedValue({ success: true, status: 201, provider: 'sendpulse', messageId: '<ok@sendpulse>' });
    mocks.checkAuthRateLimit.mockResolvedValue('allowed');
    mocks.checkEmailChangeAbuse.mockResolvedValue('allowed');
  });

  it('prefers display_name, falls back to username without @, and uses Olá, only when empty', () => {
    expect(formatRecipientGreetingName({ displayName: '  Awerkori Prime  ', username: '@awerkori3' })).toBe('Awerkori Prime');
    expect(formatRecipientGreetingName({ displayName: '   ', username: '@awerkori3' })).toBe('awerkori3');
    expect(formatRecipientGreetingName({ displayName: null, username: 'awerkori3' })).toBe('awerkori3');
    expect(formatRecipientGreetingName({ displayName: null, username: '', metaUsername: '@meta_user' })).toBe('meta_user');
    expect(formatRecipientGreetingName({ displayName: '  ', username: '  ', metaDisplayName: '', fallbackName: null })).toBeUndefined();

    const withHandle = generateEmailHtml({
      type: 'SECURITY_2FA_ENABLED',
      title: '2FA ativado',
      body: 'Seu autenticador foi ativado.',
      deepLink: '/me',
      recipientName: formatRecipientGreetingName({ displayName: '', username: '@awerkori3' })
    });
    expect(withHandle.html).toContain('Olá, <strong');
    expect(withHandle.html).toContain('awerkori3');
    expect(withHandle.html).not.toContain('Olá, <strong class="greeting-strong" style="color: #ffffff; font-weight: 700; overflow-wrap: anywhere; word-break: break-word;">Membro</strong>');
    expect(withHandle.text).toContain('Olá, awerkori3,');

    const anonymous = generateEmailHtml({
      type: 'AUTH_RECOVERY',
      title: 'Recuperação de Senha',
      body: 'Redefina sua senha.',
      deepLink: '/recuperar'
    });
    expect(anonymous.html).not.toContain('Membro');
    expect(anonymous.text).toContain('\n\nOlá,\n\n');
  });

  it('resolves real PG18 profile identity and reflects name/username updates immediately after cache invalidation', async () => {
    let profileState = {
      email: 'awerkori@gmail.com',
      display_name: null as string | null,
      username: 'awerkori3',
      meta_display_name: null as string | null,
      meta_username: null as string | null
    };

    mocks.executeYugabyteSql.mockImplementation(async (sql: string) => {
      const q = String(sql);
      if (q.includes('FROM auth.users u') && q.includes('LEFT JOIN public.members m')) {
        return { rows: [{ ...profileState }] };
      }
      return { rows: [] };
    });

    const first = await resolveRecipientContact(USER_1, {});
    expect(first).toEqual({ email: 'awerkori@gmail.com', name: 'awerkori3' });

    // Simulate user updating display_name on profile
    profileState = { ...profileState, display_name: 'Awerkori Novo' };
    // Before invalidation, cached short-TTL returns previous value
    expect((await resolveRecipientContact(USER_1, {})).name).toBe('awerkori3');
    // After invalidation (triggered by profile/username actions), updated name is immediately reflected
    invalidateRecipientContactCache(USER_1);
    const refreshed = await resolveRecipientContact(USER_1, {});
    expect(refreshed).toEqual({ email: 'awerkori@gmail.com', name: 'Awerkori Novo' });

    // No name/username anywhere -> undefined
    mocks.executeYugabyteSql.mockResolvedValueOnce({
      rows: [{ email: 'anon@test.local', display_name: '   ', username: '', meta_display_name: null, meta_username: null }]
    });
    const anon = await resolveRecipientContact(USER_2, {});
    expect(anon).toEqual({ email: 'anon@test.local', name: undefined });
  });

  it('passes personalized greeting in direct auth flows (recovery & email change)', async () => {
    mocks.executeYugabyteSql.mockImplementation(async (sql: string) => {
      const q = String(sql);
      if (q.includes('FROM auth.users u') && q.includes('LEFT JOIN public.members m')) {
        return {
          rows: [
            {
              id: USER_3,
              email: 'teste@nox.test',
              current_email: 'teste@nox.test',
              encrypted_password: 'hash',
              updated_at: new Date().toISOString(),
              fingerprint: 'fp123',
              exists: false,
              password_ok: true,
              display_name: null,
              username: 'awerkori3',
              meta_display_name: null,
              meta_username: null
            }
          ]
        };
      }
      return { rows: [] };
    });

    const recFd = new FormData();
    recFd.set('email', 'teste@nox.test');
    await authActions.default({
      request: new Request('https://projectnox.org/recuperar', { method: 'POST', body: recFd }),
      url: new URL('https://projectnox.org/recuperar'),
      params: { auth: 'recuperar' },
      cookies: { get: () => undefined, set: () => {}, delete: () => {} },
      platform: { env: { DATABASE_URL: 'postgresql://local/nox' } }
    } as any);

    expect(mocks.sendBrevoEmail).toHaveBeenCalledTimes(1);
    const recCall = mocks.sendBrevoEmail.mock.calls[0][0];
    expect(recCall.toName).toBe('awerkori3');
    expect(recCall.htmlContent).toContain('awerkori3');
    expect(recCall.textContent).toContain('Olá, awerkori3,');
    expect(recCall.htmlContent).not.toContain('Olá, <strong class="greeting-strong" style="color: #ffffff; font-weight: 700; overflow-wrap: anywhere; word-break: break-word;">Membro</strong>');

    mocks.sendBrevoEmail.mockClear();
    const emailFd = new FormData();
    emailFd.set('newEmail', 'novo@nox.test');
    emailFd.set('currentPassword', 'SenhaForte123!');
    await meActions.requestEmailChange({
      request: new Request('https://projectnox.org/me', { method: 'POST', body: emailFd }),
      url: new URL('https://projectnox.org/me'),
      locals: { user: { id: USER_3, email: 'teste@nox.test' } },
      getClientAddress: () => '127.0.0.1',
      platform: { env: { DATABASE_URL: 'postgresql://local/nox' } }
    } as any);

    expect(mocks.sendBrevoEmail).toHaveBeenCalledTimes(1);
    const changeCall = mocks.sendBrevoEmail.mock.calls[0][0];
    expect(changeCall.toName).toBe('awerkori3');
    expect(changeCall.htmlContent).toContain('awerkori3');
    expect(changeCall.textContent).toContain('Olá, awerkori3,');
  });

  it('triggers immediate non-blocking dispatch for Node platform (2FA) while staying deferred on Cloudflare Workers', async () => {
    expect(canDispatchOutboxImmediately(undefined)).toBe(true);
    expect(canDispatchOutboxImmediately({ env: { DATABASE_URL: 'postgresql://local/nox' } })).toBe(true);
    expect(canDispatchOutboxImmediately({ env: { HYPERDRIVE: { connectionString: 'postgres://cf' } } })).toBe(false);
    expect(canDispatchOutboxImmediately({ env: {}, context: { waitUntil: () => {} } })).toBe(false);

    const outboxClaims: string[] = [];
    mocks.executeYugabyteSql.mockImplementation(async (sql: string, params: any[] = []) => {
      const q = String(sql);
      if (q.includes('INSERT INTO public.notifications')) return { rows: [{ id: 'notif-2fa-1' }] };
      if (q.includes('FROM auth.users u') && q.includes('LEFT JOIN public.members m')) {
        return { rows: [{ email: 'awerkori@gmail.com', display_name: null, username: 'awerkori3' }] };
      }
      if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        return { rows: [{ id: 'outbox-2fa-1' }] };
      }
      if (q.includes("SET status = 'PROCESSING'") && q.includes('WHERE id = $1')) {
        outboxClaims.push(params[0]);
        return {
          rows: [
            {
              id: 'outbox-2fa-1',
              recipient_email: 'awerkori@gmail.com',
              subject: '[Project Nox] 2FA ativado',
              html_body: '<p>Olá, awerkori3</p>',
              text_body: 'Olá, awerkori3',
              event_type: 'SECURITY_2FA_ENABLED',
              provider: 'sendpulse',
              attempts: 0
            }
          ]
        };
      }
      return { rows: [] };
    });

    const nodePlatform = { env: { DATABASE_URL: 'postgresql://local/nox' } };
    const res = await createNotification(
      {
        recipientUserId: USER_1,
        type: 'SECURITY_2FA_ENABLED',
        title: 'Autenticação em duas etapas ativada',
        body: 'O segundo fator (2FA) foi ativado.',
        deepLink: '/me?tab=settings',
        priority: 'URGENT',
        platform: nodePlatform
      },
      nodePlatform
    );

    expect(res.emailQueued).toBe(true);
    expect(res.outboxId).toBe('outbox-2fa-1');

    // Allow scheduled microtask immediate dispatch to run and call SendPulse
    await new Promise((r) => setTimeout(r, 20));
    expect(outboxClaims).toEqual(['outbox-2fa-1']);
    expect(mocks.sendSendPulseEmail).toHaveBeenCalledTimes(1);

    // Bounded concurrency + burst queue guard rejects overflow (> 12 active + 32 queued) safely
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const scheduled = Array.from({ length: 45 }, () => scheduleImmediateOutboxTask(() => gate));
    expect(scheduled.slice(0, 44).every(Boolean)).toBe(true);
    expect(scheduled[44]).toBe(false);
    release();
    await new Promise((r) => setTimeout(r, 20));
  });
});
