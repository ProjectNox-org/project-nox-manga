import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendBrevoEmail: vi.fn(),
  executePostgresSql: vi.fn(),
  withPostgresTransaction: vi.fn(),
  checkEmailChangeAbuse: vi.fn(),
  signEmailChangeToken: vi.fn(),
  verifyEmailChangeToken: vi.fn(),
  applyEmailChange: vi.fn(),
  invalidateUserSession: vi.fn()
}));

vi.mock('$lib/server/brevo', () => ({ sendBrevoEmail: mocks.sendBrevoEmail }));
vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresTransaction: mocks.withPostgresTransaction
}));
vi.mock('$lib/server/auth-abuse-limit', () => ({ checkEmailChangeAbuse: mocks.checkEmailChangeAbuse }));
vi.mock('$lib/server/account-security', () => ({
  EMAIL_CHANGE_STATE_SQL: 'fingerprint_sql',
  decryptSecret: vi.fn(),
  encryptSecret: vi.fn(),
  generateRecoveryCodes: vi.fn(),
  hashRecoveryCode: vi.fn(),
  listActiveSessions: vi.fn(),
  revokeAllSessions: vi.fn(),
  revokeSession: vi.fn(),
  signEmailChangeToken: mocks.signEmailChangeToken,
  verifyEmailChangeToken: mocks.verifyEmailChangeToken,
  applyEmailChange: mocks.applyEmailChange
}));
vi.mock('$lib/server/session-cache', () => ({ invalidateUserSession: mocks.invalidateUserSession }));
vi.mock('$lib/server/postgres-auth', () => ({ clearAllAuthCookies: vi.fn() }));
vi.mock('$lib/server/notifications', () => ({ createNotification: vi.fn(async () => ({ notificationId: 'n1', emailQueued: false })) }));
vi.mock('$lib/server/account-email-outbox', () => ({ maskEmail: (e: string) => { const i = e.lastIndexOf('@'); return i <= 0 ? '***' : `${e[0]}***@${e.slice(i + 1)}`; } }));
vi.mock('$lib/server/media', () => ({ storeImage: vi.fn(), RateLimitError: class extends Error {} }));
vi.mock('$lib/server/reading-history', () => ({ enrichReadingRowsWithCatalog: vi.fn() }));
vi.mock('$lib/server/totp', () => ({ generateTotpSecret: vi.fn(), totpUri: vi.fn(), verifyTotp: vi.fn() }));
vi.mock('$lib/avatar', () => ({ normalizeAvatarCrop: vi.fn() }));
vi.mock('$lib/cosmetics-catalog', () => ({ CURATED_COSMETIC_ITEMS: [] }));
vi.mock('$lib/usernames', () => ({ validateUsername: vi.fn() }));
vi.mock('qrcode', () => ({ default: { toString: vi.fn() } }));

import { actions } from '../src/routes/me/+page.server';
import { POST as confirmEmail } from '../src/routes/auth/confirm-email/+server';

const requestEmailChange = (actions as any).requestEmailChange;

function changeEvent(fields: Record<string, string>) {
  return {
    request: new Request('http://localhost/me?/requestEmailChange', {
      method: 'POST',
      body: new URLSearchParams(fields)
    }),
    locals: { user: { id: 'user-1' } },
    platform: { env: {} },
    url: new URL('http://localhost'),
    getClientAddress: () => '127.0.0.1'
  };
}

function confirmEvent(token = 'token-1') {
  return {
    request: new Request('http://localhost/auth/confirm-email', {
      method: 'POST',
      body: new URLSearchParams({ token })
    }),
    cookies: { get: vi.fn(() => ''), set: vi.fn(), delete: vi.fn() },
    platform: { env: {} }
  };
}

async function redirectOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error: any) {
    return error;
  }
  throw new Error('expected a redirect');
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.checkEmailChangeAbuse.mockResolvedValue('allowed');
  mocks.executePostgresSql.mockResolvedValue({
    rows: [{ current_email: 'old@example.com', fingerprint: 'fp', exists: false, password_ok: true }]
  });
  mocks.signEmailChangeToken.mockResolvedValue('token-1');
  mocks.sendBrevoEmail.mockResolvedValue({ success: true, status: 201 });
  mocks.verifyEmailChangeToken.mockResolvedValue({
    userId: 'user-1',
    newEmail: 'new@example.com',
    oldEmail: 'old@example.com',
    fingerprint: 'fp'
  });
  mocks.applyEmailChange.mockResolvedValue(true);
});

describe('requestEmailChange', () => {
  it('reports success only after the confirmation mail was accepted', async () => {
    const result = await requestEmailChange(changeEvent({ newEmail: 'New@Example.com', currentPassword: 'pw' }));

    expect(result).toMatchObject({ success: true });
    expect(mocks.sendBrevoEmail).toHaveBeenCalledWith(
      expect.objectContaining({ toEmail: 'new@example.com', tags: ['email-change'] })
    );
  });

  it('sends the official template with a plain-text part and the tokenised link', async () => {
    await requestEmailChange(changeEvent({ newEmail: 'New@Example.com', currentPassword: 'pw' }));

    const payload = mocks.sendBrevoEmail.mock.calls[0][0];
    expect(payload.subject).toContain('Project Nox');
    expect(payload.htmlContent).toContain('/auth/confirm-email?token=token-1');
    expect(payload.htmlContent).toContain('Confirmar Novo E-mail');
    expect(payload.textContent).toContain('Project Nox — projectnox.org');
    expect(payload.textContent).toContain('Acessar: http://localhost/auth/confirm-email?token=token-1');
    expect(payload.textContent).not.toContain('<');
  });

  it('does not claim success when the provider rejects the mail', async () => {
    mocks.sendBrevoEmail.mockResolvedValue({ success: false, status: 400, error: 'provider detail' });

    const result = await requestEmailChange(changeEvent({ newEmail: 'new@example.com', currentPassword: 'pw' }));

    expect(result.status).toBe(503);
    expect(result.data.error).toContain('Não foi possível enviar');
    expect(result.data.error).not.toContain('provider detail');
    expect(result).not.toHaveProperty('success');
  });

  it('surfaces provider rate limiting as 429 without exposing the address', async () => {
    mocks.sendBrevoEmail.mockResolvedValue({ success: false, status: 429, isRateLimit: true, retryAfterSeconds: 30 });

    const result = await requestEmailChange(changeEvent({ newEmail: 'new@example.com', currentPassword: 'pw' }));

    expect(result.status).toBe(429);
    expect(result.data.error).not.toContain('new@example.com');
  });

  it('fails closed when the abuse check returns an unexpected status', async () => {
    mocks.checkEmailChangeAbuse.mockResolvedValue('something-new');

    const result = await requestEmailChange(changeEvent({ newEmail: 'new@example.com', currentPassword: 'pw' }));

    expect(result.status).toBe(503);
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
    expect(mocks.signEmailChangeToken).not.toHaveBeenCalled();
  });

  it('fails closed when the abuse check is unavailable', async () => {
    mocks.checkEmailChangeAbuse.mockResolvedValue('unavailable');

    const result = await requestEmailChange(changeEvent({ newEmail: 'new@example.com', currentPassword: 'pw' }));

    expect(result.status).toBe(503);
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
  });
});

describe('email change confirmation', () => {
  it('completes the change without sending a second copy of the notice', async () => {
    const redirect = await redirectOf(confirmEmail(confirmEvent()));

    expect(redirect.status).toBe(303);
    expect(redirect.location).toBe('/auth/confirm-email?state=done');
    // applyEmailChange enqueues the notice on its own transaction; a direct
    // send here would be the duplicate this cutover removes.
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
    expect(mocks.applyEmailChange).toHaveBeenCalledWith(
      expect.objectContaining({ oldEmail: 'old@example.com', newEmail: 'new@example.com' }),
      expect.anything()
    );
  });

  it('still completes the change and invalidates the session', async () => {
    const redirect = await redirectOf(confirmEmail(confirmEvent()));

    expect(redirect.location).toBe('/auth/confirm-email?state=done');
    expect(mocks.invalidateUserSession).toHaveBeenCalledWith('user-1');
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
  });

  it('sends no notice when the change was not applied', async () => {
    mocks.applyEmailChange.mockResolvedValue(false);

    const redirect = await redirectOf(confirmEmail(confirmEvent()));

    expect(redirect.location).toBe('/auth/confirm-email?state=error');
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
  });
});
