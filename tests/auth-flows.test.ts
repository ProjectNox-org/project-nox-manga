import { beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_SECRET = 'auth-flow-test-secret-at-least-32-chars-long';
process.env.AUTH_SECRET = TEST_SECRET;

const mocks = vi.hoisted(() => ({
  claimInvite: vi.fn(),
  authenticateWithPostgres: vi.fn(),
  registerWithPostgres: vi.fn(),
  setAuthCookie: vi.fn(),
  sendBrevoEmail: vi.fn(),
  executePostgresSql: vi.fn(),
  withPostgresTransaction: vi.fn(),
  txQuery: vi.fn(),
  checkAuthAttemptAbuse: vi.fn(async (_input: any) => 'allowed'),
  checkCanonicalAuthSubjectAbuse: vi.fn(async (_input: any) => 'allowed')
}));

vi.mock('$lib/server/invites', () => ({ claimInvite: mocks.claimInvite }));
vi.mock('$lib/server/auth-abuse-limit', () => ({
  checkAuthAttemptAbuse: mocks.checkAuthAttemptAbuse,
  checkCanonicalAuthSubjectAbuse: mocks.checkCanonicalAuthSubjectAbuse
}));
vi.mock('$lib/server/brevo', () => ({ sendBrevoEmail: mocks.sendBrevoEmail }));
vi.mock('$lib/server/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/postgres')>();
  return {
    ...actual,
    executePostgresSql: mocks.executePostgresSql,
    withPostgresTransaction: mocks.withPostgresTransaction
  };
});
vi.mock('$lib/server/postgres-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/postgres-auth')>();
  return {
    ...actual,
    authenticateWithPostgres: mocks.authenticateWithPostgres,
    registerWithPostgres: mocks.registerWithPostgres,
    setAuthCookie: mocks.setAuthCookie
  };
});

import { signSessionJwt } from '../src/lib/server/postgres-auth';
import { signEmailChangeToken, verifyEmailChangeToken } from '../src/lib/server/account-security';
import { actions, load } from '../src/routes/[auth=auth]/+page.server';
import { GET } from '../src/routes/auth/confirm/+server';
import { GET as confirmEmailGET, POST as confirmEmailPOST } from '../src/routes/auth/confirm-email/+server';

function event(mode = 'entrar', fields: Record<string, string> = { email: 'reader@example.invalid', password: 'long-password' }) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return {
    params: { auth: mode },
    url: new URL(`https://nox.invalid/${mode}`),
    locals: { user: null },
    cookies: { set: vi.fn(), get: vi.fn(), delete: vi.fn() },
    request: { formData: async () => form, headers: new Headers() }
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authenticateWithPostgres.mockResolvedValue({
    success: true,
    session: {
      user: { id: '11111111-1111-1111-1111-111111111111', email: 'reader@example.invalid', role: 'USER' },
      access_token: 'valid-token',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: new Date(Date.now() + 3_600_000),
      session_id: '22222222-2222-2222-2222-222222222222'
    }
  });
  mocks.registerWithPostgres.mockResolvedValue({
    success: true,
    user: { id: '11111111-1111-1111-1111-111111111111', email: 'reader@example.invalid', role: 'USER' }
  });
  mocks.executePostgresSql.mockImplementation(async (sql: string) => {
    if (String(sql).includes('INSERT INTO public.member_sessions')) {
      return { rowCount: 1, rows: [{ id: '22222222-2222-2222-2222-222222222222' }] };
    }
    return { rows: [] };
  });
  mocks.withPostgresTransaction.mockImplementation(async (_env: any, cb: any) =>
    cb({ query: mocks.txQuery })
  );
  mocks.txQuery.mockResolvedValue({ rowCount: 1, rows: [{ id: '11111111-1111-1111-1111-111111111111' }] });
});

describe('account actions', () => {
  it.each([
    { code: 'email_not_confirmed' },
    { status: 400, message: 'Email not confirmed' }
  ])('preserves unconfirmed-account handling for provider error variants', async (error) => {
    mocks.authenticateWithPostgres.mockResolvedValueOnce({ success: false, error });
    expect(await actions.default(event())).toMatchObject({ status: 400, data: { unconfirmed: true } });
    expect(mocks.claimInvite).not.toHaveBeenCalled();
  });
  it.each([
    ['entrar', {}],
    ['cadastrar', { username: 'reader_qa' }],
    ['recuperar', {}],
    ['entrar', { intent: 'resend_confirmation' }]
  ])('blocks rate-limited %s requests before querying the database', async (mode, extra) => {
    const e = event(mode, { email: 'reader@example.invalid', password: 'long-password', ...extra });
    e.request.headers = new Headers({ 'cf-connecting-ip': '203.0.113.8' });
    e.platform = { env: {
      AUTH_SECRET: TEST_SECRET,
      AUTH_ORIGIN_RATE_LIMIT: { limit: vi.fn().mockResolvedValue({ success: false }) },
      AUTH_IDENTITY_RATE_LIMIT: { limit: vi.fn().mockResolvedValue({ success: true }) }
    } };
    expect(await actions.default(e)).toMatchObject({ status: 429 });
    expect(mocks.authenticateWithPostgres).not.toHaveBeenCalled();
    expect(mocks.registerWithPostgres).not.toHaveBeenCalled();
    expect(mocks.executePostgresSql).not.toHaveBeenCalled();
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
  });
  it.each([
    ['entrar', 'Nome De Exibicao!'],
    ['cadastrar', 'invalid'],
    ['recuperar', 'invalid']
  ])(
    'rejects invalid identifier for %s before calling Auth',
    async (mode, badIdentifier) => {
      const e = event(mode, { email: badIdentifier, password: 'long-password' });
      expect(await actions.default(e)).toMatchObject({ status: 400 });
      expect(mocks.authenticateWithPostgres).not.toHaveBeenCalled();
      expect(mocks.registerWithPostgres).not.toHaveBeenCalled();
    }
  );

  it('never fails login on a 7-character password with a 10-character length message', async () => {
    mocks.authenticateWithPostgres.mockResolvedValueOnce({
      success: false,
      error: { message: 'E-mail, @usuário ou senha incorretos.', status: 400 }
    });
    const res = await actions.default(event('entrar', { email: 'reader@example.invalid', password: '1234567' }));
    expect(res).toMatchObject({ status: 400 });
    expect(String((res as any).data?.message || '')).not.toContain('10 caracteres');
    expect(mocks.authenticateWithPostgres).toHaveBeenCalledWith('reader@example.invalid', '1234567', undefined);
  });

  it('allows login via handle and @handle and applies canonical rate-limit when account resolves', async () => {
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'reader@example.invalid' }]
    });
    const e = event('entrar', { email: '@Reader_QA', password: '1234567' });
    await expect(actions.default(e)).rejects.toMatchObject({ status: 303, location: '/biblioteca' });
    expect(mocks.checkAuthAttemptAbuse).toHaveBeenCalledWith(expect.objectContaining({ mode: 'entrar', subject: '@reader_qa' }));
    expect(mocks.checkCanonicalAuthSubjectAbuse).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'entrar', canonicalId: '11111111-1111-1111-1111-111111111111' })
    );
    expect(mocks.authenticateWithPostgres).toHaveBeenCalledWith('@Reader_QA', '1234567', undefined);

    mocks.checkCanonicalAuthSubjectAbuse.mockResolvedValueOnce('limited');
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'reader@example.invalid' }]
    });
    expect(await actions.default(event('entrar', { email: 'reader_qa', password: '1234567' }))).toMatchObject({ status: 429 });
  });

  it.each(['short', 'x'.repeat(129)])('rejects password outside limits', async (password) => {
    const e = event('cadastrar', { email: 'reader@example.invalid', password });
    expect(await actions.default(e)).toMatchObject({ status: 400 });
    expect(mocks.registerWithPostgres).not.toHaveBeenCalled();
  });

  it('claims editorial invitation only after successful password authentication', async () => {
    const e = event();
    await expect(actions.default(e)).rejects.toMatchObject({ status: 303, location: '/biblioteca' });
    expect(mocks.authenticateWithPostgres).toHaveBeenCalledWith('reader@example.invalid', 'long-password', undefined);
    expect(mocks.claimInvite).toHaveBeenCalledWith(e.locals);
    expect(mocks.authenticateWithPostgres.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.claimInvite.mock.invocationCallOrder[0]
    );
  });

  it('applies the persistent attempt limit on Node (no Cloudflare limiter bindings)', async () => {
    mocks.checkAuthAttemptAbuse.mockResolvedValueOnce('limited');
    expect(await actions.default(event())).toMatchObject({ status: 429 });
    mocks.checkAuthAttemptAbuse.mockResolvedValueOnce('unavailable');
    expect(await actions.default(event())).toMatchObject({ status: 503 });
    expect(mocks.authenticateWithPostgres).not.toHaveBeenCalled();
    expect(mocks.checkAuthAttemptAbuse).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'entrar', subject: 'reader@example.invalid' }));
  });

  it('does not claim roles or expose provider details after invalid login', async () => {
    mocks.authenticateWithPostgres.mockResolvedValueOnce({
      success: false,
      error: { message: 'private provider detail' }
    });
    const e = event();
    const result = await actions.default(e);
    expect(result).toMatchObject({ status: 400 });
    expect(mocks.claimInvite).not.toHaveBeenCalled();
  });

  it('guides an existing unconfirmed account without exposing provider details', async () => {
    mocks.authenticateWithPostgres.mockResolvedValueOnce({
      success: false,
      error: { unconfirmed: true, message: 'Verifique seu e-mail para continuar.' }
    });
    const e = event();
    const result = await actions.default(e);
    expect(result).toMatchObject({
      status: 400,
      data: {
        message: 'Verifique seu e-mail para continuar.',
        unconfirmed: true,
        email: 'reader@example.invalid'
      }
    });
    expect(mocks.claimInvite).not.toHaveBeenCalled();
  });

  it('sends registration confirmation without claiming unverified roles', async () => {
    const e = event('cadastrar', {
      displayName: 'Reader QA',
      username: 'reader_qa',
      email: 'reader@example.invalid',
      emailConfirm: 'reader@example.invalid',
      password: 'long-password',
      passwordConfirm: 'long-password',
      acceptTerms: 'on'
    });
    expect(await actions.default(e)).toMatchObject({ success: true });
    expect(mocks.registerWithPostgres).toHaveBeenCalledWith(
      'reader@example.invalid',
      'long-password',
      'reader_qa',
      'Reader QA',
      undefined,
      { termsVersion: '2026-12-07', privacyVersion: '2026-12-07' }
    );
    expect(mocks.claimInvite).not.toHaveBeenCalled();
  });

  it('requires explicit Terms of Use acceptance during signup', async () => {
    const e = event('cadastrar', {
      displayName: 'Reader QA',
      username: 'reader_qa',
      email: 'reader@example.invalid',
      emailConfirm: 'reader@example.invalid',
      password: 'long-password',
      passwordConfirm: 'long-password'
    });
    expect(await actions.default(e)).toMatchObject({
      status: 400,
      data: { message: 'Você precisa aceitar os Termos de Uso para criar sua conta.' }
    });
    expect(mocks.registerWithPostgres).not.toHaveBeenCalled();
  });

  it('validates displayName, reserved handles, email confirmation and password confirmation on signup', async () => {
    expect(
      await actions.default(
        event('cadastrar', {
          username: 'reader_qa',
          email: 'reader@example.invalid',
          emailConfirm: 'reader@example.invalid',
          password: 'long-password',
          passwordConfirm: 'long-password'
        })
      )
    ).toMatchObject({ status: 400 });

    expect(
      await actions.default(
        event('cadastrar', {
          displayName: 'Admin',
          username: 'admin',
          email: 'reader@example.invalid',
          emailConfirm: 'reader@example.invalid',
          password: 'long-password',
          passwordConfirm: 'long-password'
        })
      )
    ).toMatchObject({ status: 400 });

    expect(
      await actions.default(
        event('cadastrar', {
          displayName: 'Reader QA',
          username: 'reader_qa',
          email: 'reader@example.invalid',
          emailConfirm: 'other@example.invalid',
          password: 'long-password',
          passwordConfirm: 'long-password'
        })
      )
    ).toMatchObject({ status: 400 });

    expect(
      await actions.default(
        event('cadastrar', {
          displayName: 'Reader QA',
          username: 'reader_qa',
          email: 'reader@example.invalid',
          emailConfirm: 'reader@example.invalid',
          password: 'long-password',
          passwordConfirm: 'different-password'
        })
      )
    ).toMatchObject({ status: 400 });

    expect(mocks.registerWithPostgres).not.toHaveBeenCalled();
  });

  it('requires a username before attempting registration', async () => {
    const missing = event('cadastrar', {
      displayName: 'Reader QA',
      email: 'reader@example.invalid',
      emailConfirm: 'reader@example.invalid',
      password: 'long-password',
      passwordConfirm: 'long-password'
    });
    expect(await actions.default(missing)).toMatchObject({
      status: 400,
      data: { message: 'Informe um @handle para criar sua conta.' }
    });
    expect(mocks.registerWithPostgres).not.toHaveBeenCalled();
  });

  it('shows confirmed-email notice when redirected with confirmado=1', () => {
    const e = event();
    e.url.searchParams.set('confirmado', '1');
    expect(load(e).notice).toContain('confirmado');
  });

  it('shows expired-link guidance without reflecting arbitrary query text', () => {
    const e = event();
    e.url.searchParams.set('erro', 'link-expirado');
    expect(load(e).error).toContain('expirou');
    e.url.searchParams.set('erro', '<script>alert(1)</script>');
    expect(load(e).error).toBe('');
  });
});

describe('confirmation callback', () => {
  it.each(['signup', 'recovery'])('validates %s token and redirects safely', async (type) => {
    const e = event();
    const token = await signSessionJwt(
      {
        sub: '11111111-1111-1111-1111-111111111111',
        email: 'reader@example.invalid',
        type,
        fp: 'initial',
        exp: Math.floor(Date.now() / 1000) + 3600
      },
      TEST_SECRET
    );
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ id: '11111111-1111-1111-1111-111111111111', encrypted_password: null, updated_at: 'initial' }]
    });
    e.url = new URL(
      `https://nox.invalid/auth/confirm?token_hash=${token}&type=${type}&next=https://attacker.invalid`
    );
    await expect(GET(e)).rejects.toMatchObject({
      status: 303,
      location: type === 'recovery' ? '/redefinir' : '/entrar?confirmado=1'
    });
  });

  it('rejects legacy code query param with link-expirado', async () => {
    const e = event();
    e.url = new URL('https://nox.invalid/auth/confirm?code=legacy-pkce-code');
    await expect(GET(e)).rejects.toMatchObject({
      status: 303,
      location: '/entrar?erro=link-expirado'
    });
  });

  it('rejects unsupported token types', async () => {
    const e = event();
    e.url = new URL('https://nox.invalid/auth/confirm?token_hash=some-token&type=invite');
    await expect(GET(e)).rejects.toMatchObject({
      status: 303,
      location: '/entrar?erro=link-expirado'
    });
  });

  it('expired confirmation redirects to link-expirado', async () => {
    const e = event();
    const expiredToken = await signSessionJwt(
      {
        sub: '11111111-1111-1111-1111-111111111111',
        type: 'signup',
        exp: Math.floor(Date.now() / 1000) - 3600 // Expired 1 hour ago
      },
      TEST_SECRET
    );
    e.url = new URL(`https://nox.invalid/auth/confirm?token_hash=${expiredToken}&type=signup`);
    await expect(GET(e)).rejects.toMatchObject({
      status: 303,
      location: '/entrar?erro=link-expirado'
    });
  });
});

describe('password recovery for accounts without a stored password', () => {
  const USER_ID = '11111111-1111-1111-1111-111111111111';
  const updatedAt = new Date('2026-11-29T12:34:56.789Z');

  async function issueRecoveryToken(row: Record<string, unknown>) {
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ id: USER_ID, email: 'reader@example.invalid', ...row }]
    });
    expect(await actions.default(event('recuperar'))).toMatchObject({ success: true });
    const html = String(mocks.sendBrevoEmail.mock.calls[0][0].htmlContent);
    const match = /[?&]token_hash=([^&"]+)/.exec(html);
    expect(match).not.toBeNull();
    return match![1];
  }

  it('uses a canonical fingerprint so a Date/ISO updated_at still confirms', async () => {
    const token = await issueRecoveryToken({ encrypted_password: null, updated_at: updatedAt });

    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ encrypted_password: null, updated_at: updatedAt }]
    });
    const e = event();
    e.url = new URL(`https://nox.invalid/auth/confirm?token_hash=${token}&type=recovery`);
    await expect(GET(e)).rejects.toMatchObject({ status: 303, location: '/redefinir' });
  });

  it('invalidates the link once updated_at changed', async () => {
    const token = await issueRecoveryToken({ encrypted_password: null, updated_at: updatedAt });

    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ encrypted_password: null, updated_at: new Date('2026-11-29T13:00:00.000Z') }]
    });
    const e = event();
    e.url = new URL(`https://nox.invalid/auth/confirm?token_hash=${token}&type=recovery`);
    await expect(GET(e)).rejects.toMatchObject({
      status: 303,
      location: '/entrar?erro=link-expirado'
    });
  });

  it('compares the same canonical fingerprint when resetting the password', async () => {
    const token = await issueRecoveryToken({ encrypted_password: null, updated_at: updatedAt });

    const e = event('redefinir', { email: 'reader@example.invalid', password: 'new-long-password', passwordConfirm: 'new-long-password' });
    e.cookies.get.mockImplementation((name: string) =>
      name === 'nox-recovery-pending' ? token : undefined
    );
    expect(await actions.default(e)).toMatchObject({ success: true });

    const [sql, params] = mocks.txQuery.mock.calls[0];
    expect(sql).toContain(`to_char(updated_at AT TIME ZONE 'UTC'`);
    expect(params).toEqual([USER_ID, 'new-long-password', updatedAt.toISOString()]);
  });
});

describe('email-change confirmation links', () => {
  const USER_ID = '11111111-1111-1111-1111-111111111111';
  const STATE = { userId: USER_ID, newEmail: 'new@example.invalid', oldEmail: 'old@example.invalid', fingerprint: 'fingerprint-1' };

  it('delegates type=email_change to the side-effect-free confirmation page', async () => {
    const token = await signEmailChangeToken(STATE, undefined);
    expect(await verifyEmailChangeToken(token, undefined)).toEqual(STATE);
    const e = event();
    e.url = new URL(`https://nox.invalid/auth/confirm?token_hash=${encodeURIComponent(token)}&type=email_change`);
    const redirectErr = await GET(e).catch((err: any) => err);
    expect(redirectErr).toMatchObject({ status: 303 });
    expect(redirectErr.location).toMatch(/^\/auth\/confirm-email\?token=/);

    const delegated = new URL(redirectErr.location, 'https://nox.invalid');
    expect(delegated.searchParams.get('token')).toBe(token);
    // The confirmation page trades the URL token for an HttpOnly cookie and
    // redirects to a clean address, so the bearer value never stays in the URL.
    const follow = event();
    follow.url = delegated;
    const followRedirect = await confirmEmailGET(follow).catch((err: any) => err);
    expect(followRedirect).toMatchObject({ status: 303, location: '/auth/confirm-email' });
    expect(followRedirect.location).not.toContain('token');
    expect(follow.cookies.set).toHaveBeenCalledWith(
      'nox-email-change',
      token,
      expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/auth/confirm-email' })
    );

    const render = event();
    render.cookies.get.mockReturnValue(token);
    const page = await confirmEmailGET(render);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="token"');
    // Prefetch/scanning only renders the form: no UPDATE is issued by GET.
    expect(mocks.withPostgresTransaction).not.toHaveBeenCalled();
  });

  it('applies the change only on POST with the bound account state', async () => {
    const token = await signEmailChangeToken(STATE, undefined);
    mocks.txQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: USER_ID }] }).mockResolvedValueOnce({ rowCount: 3, rows: [] });
    const e = event('confirmar', { token });
    e.url = new URL('https://nox.invalid/auth/confirm-email');
    await expect(confirmEmailPOST(e)).rejects.toMatchObject({
      status: 303,
      location: '/auth/confirm-email?state=done'
    });
    expect(mocks.txQuery).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('UPDATE auth.users SET email = $2'),
      [USER_ID, 'new@example.invalid', 'old@example.invalid', 'fingerprint-1']
    );
    expect(mocks.txQuery).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('UPDATE public.member_sessions SET revoked_at = now()'),
      [USER_ID]
    );
  });

  it('rejects a replayed or stale token when the guarded UPDATE touches zero rows', async () => {
    const token = await signEmailChangeToken(STATE, undefined);
    mocks.txQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    const e = event('confirmar', { token });
    e.url = new URL('https://nox.invalid/auth/confirm-email');
    await expect(confirmEmailPOST(e)).rejects.toMatchObject({
      status: 303,
      location: '/auth/confirm-email?state=error'
    });
    expect(mocks.txQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('member_sessions'),
      expect.anything()
    );
  });

  it('fails closed on a unique-constraint race at confirmation time', async () => {
    const token = await signEmailChangeToken(STATE, undefined);
    mocks.txQuery.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const e = event('confirmar', { token });
    e.url = new URL('https://nox.invalid/auth/confirm-email');
    await expect(confirmEmailPOST(e)).rejects.toMatchObject({
      status: 303,
      location: '/auth/confirm-email?state=error'
    });
  });

  it('fails closed when the DB transaction is unavailable', async () => {
    const token = await signEmailChangeToken(STATE, undefined);
    mocks.withPostgresTransaction.mockRejectedValueOnce(new Error('POSTGRES_TRANSACTION_UNAVAILABLE'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = event('confirmar', { token });
    e.url = new URL('https://nox.invalid/auth/confirm-email');
    await expect(confirmEmailPOST(e)).rejects.toMatchObject({
      status: 303,
      location: '/auth/confirm-email?state=error'
    });
    // Logs carry a bounded code only: never the token or the addresses.
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('new@example.invalid');
    warn.mockRestore();
  });

  it('never silently swallows type=email', async () => {
    const token = await signEmailChangeToken(STATE, undefined);
    const e = event();
    e.url = new URL(`https://nox.invalid/auth/confirm?token_hash=${encodeURIComponent(token)}&type=email`);
    const redirectErr = await GET(e).catch((err: any) => err);
    expect(redirectErr.location).toMatch(/^\/auth\/confirm-email\?token=/);
    expect(redirectErr.location).not.toBe('/entrar');
  });
});

describe('direct auth emails use the official template identity', () => {
  it('resend confirmation sends an official subject, HTML and plain-text part with the token link', async () => {
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'reader@example.invalid', email_confirmed_at: null }]
    });

    await actions.default(
      event('entrar', { email: 'reader@example.invalid', password: 'long-password', intent: 'resend_confirmation' })
    );

    const payload = mocks.sendBrevoEmail.mock.calls[0][0];
    expect(payload.toEmail).toBe('reader@example.invalid');
    expect(payload.subject).toContain('Project Nox');
    expect(payload.htmlContent).toContain('Confirmar Minha Conta');
    expect(payload.htmlContent).toContain('/auth/confirm?token_hash=');
    expect(payload.htmlContent).toContain('type=signup');
    expect(payload.textContent).toContain('PROJECT NOX');
    expect(payload.textContent).toContain('/auth/confirm?token_hash=');
    expect(payload.textContent).toContain('Se você não solicitou este e-mail, ignore esta mensagem.');
    expect(payload.textContent).not.toContain('<');
  });

  it('password recovery sends an official subject, HTML and plain-text part with the token link', async () => {
    mocks.executePostgresSql.mockResolvedValueOnce({
      rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'reader@example.invalid', encrypted_password: null, updated_at: new Date() }]
    });

    await actions.default(event('recuperar'));

    const payload = mocks.sendBrevoEmail.mock.calls[0][0];
    expect(payload.subject).toContain('Project Nox');
    expect(payload.htmlContent).toContain('Redefinir Minha Senha');
    expect(payload.htmlContent).toContain('/auth/confirm?token_hash=');
    expect(payload.htmlContent).toContain('type=recovery');
    expect(payload.textContent).toContain('PROJECT NOX');
    expect(payload.textContent).toContain('/auth/confirm?token_hash=');
    expect(payload.textContent).not.toContain('<');
  });
});
