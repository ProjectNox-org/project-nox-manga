import { expect, test } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';

// Real browser proof for the email-change link protocol, on a dedicated dev
// server so the signing secret is known and no database user is needed.
const PORT = Number(process.env.EMAIL_CHANGE_TEST_PORT || 5191);
const BASE = `http://127.0.0.1:${PORT}`;
const PAGE = '/auth/confirm-email';
const SECRET = 'email-change-browser-test-secret-32chars';
const USER = '11111111-1111-4111-8111-111111111111';

let server: ChildProcess | undefined;

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

function mintToken(expOffsetSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const data = `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url({
    sub: USER,
    email: 'novo@example.invalid',
    old_email: 'antigo@example.invalid',
    fp: 'fp-1',
    type: 'email_change',
    iat: now,
    exp: now + expOffsetSeconds
  })}`;
  return `${data}.${createHmac('sha256', SECRET).update(data).digest('base64url')}`;
}

async function waitForServer() {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}${PAGE}?state=invalid`);
      if (response.status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`dev server did not start on ${BASE}`);
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const { default: path } = await import('node:path');
  server = spawn(process.execPath, [path.resolve('node_modules/vite/bin/vite.js'), 'dev', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'], {
    cwd: process.cwd(),
    env: { ...process.env, AUTH_SECRET: SECRET },
    stdio: 'ignore'
  });
  await waitForServer();
});

test.afterAll(() => {
  server?.kill('SIGKILL');
});

test('the token-bearing redirect is no-referrer + no-store and the next hop leaks nothing', async ({ page }) => {
  const token = mintToken();
  const requests: Array<{ url: string; referer: string | undefined }> = [];
  const responses: Array<{ status: number; referrerPolicy: string | null; cacheControl: string | null }> = [];
  page.on('request', (request) => {
    if (request.url().includes(PAGE)) requests.push({ url: request.url(), referer: request.headers()['referer'] });
  });
  page.on('response', (response) => {
    if (response.url().includes(PAGE)) {
      responses.push({
        status: response.status(),
        referrerPolicy: response.headers()['referrer-policy'] ?? null,
        cacheControl: response.headers()['cache-control'] ?? null
      });
    }
  });

  // Worst case: the link is reached from a same-site page, so a Referer exists.
  await page.goto(`${BASE}${PAGE}?token=${token}`, { referer: `${BASE}/me` });

  expect(responses[0].status).toBe(303);
  expect(responses[0].referrerPolicy).toBe('no-referrer');
  expect(responses[0].cacheControl).toContain('no-store');
  // The redirect never forwards the referring page (and would never forward the
  // token URL) to the next hop.
  expect(requests[1].referer).toBeUndefined();
  // The form document is same-origin so the browser keeps the real Origin on POST.
  expect(responses[1].status).toBe(200);
  expect(responses[1].referrerPolicy).toBe('same-origin');
  expect(new URL(page.url()).search).toBe('');

  // A server redirect replaces the entry: going back never returns to the token URL.
  await page.goBack().catch(() => null);
  expect(page.url()).not.toContain('token');
});

test('the same-origin form POST passes the Origin check and never shows the token', async ({ page }) => {
  const token = mintToken();
  const posts: Array<{ origin: string | undefined }> = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes(PAGE)) posts.push({ origin: request.headers()['origin'] });
  });

  await page.goto(`${BASE}${PAGE}?token=${token}`);
  await page.getByRole('button', { name: 'Confirmar troca de e-mail' }).click();
  await page.waitForLoadState('load');

  expect(posts).toHaveLength(1);
  expect(posts[0].origin).toBe(BASE);
  const url = new URL(page.url());
  expect(url.searchParams.get('state')).toBe('error'); // no database row to change
  expect(page.url()).not.toContain(token);
  await expect(page.locator('main')).toContainText('Não foi possível concluir');
  expect(await page.locator('body').innerText()).not.toContain(token);
});

test('a trailing-slash link redirects under no-referrer + no-store too', async ({ page }) => {
  const token = mintToken();
  const redirects: Array<{ status: number; referrerPolicy: string | null; cacheControl: string | null }> = [];
  page.on('response', (response) => {
    if (response.url().includes(PAGE) && response.status() >= 300 && response.status() < 400) {
      redirects.push({
        status: response.status(),
        referrerPolicy: response.headers()['referrer-policy'] ?? null,
        cacheControl: response.headers()['cache-control'] ?? null
      });
    }
  });

  await page.goto(`${BASE}${PAGE}/?token=${token}`, { referer: `${BASE}/me` });

  expect(redirects.length).toBeGreaterThan(0);
  for (const redirect of redirects) {
    expect(redirect.referrerPolicy).toBe('no-referrer');
    expect(redirect.cacheControl).toContain('no-store');
  }
  expect(page.url()).not.toContain('token');
  await expect(page.getByRole('button', { name: 'Confirmar troca de e-mail' })).toBeVisible();
});

test('an invalid or expired token redirects to the neutral result without a cookie', async ({ page, context }) => {
  const response = await page.goto(`${BASE}${PAGE}?token=bogus`, { referer: `${BASE}/me` });
  expect(new URL(page.url()).searchParams.get('state')).toBe('invalid');
  await expect(page.locator('main')).toContainText('Link inválido');
  // The 303 above is the redirect hop; this final document is the result page.
  expect(response?.status()).toBe(200);
  const cookies = await context.cookies();
  expect(cookies.some((cookie) => cookie.name === 'nox-email-change')).toBe(false);
});
