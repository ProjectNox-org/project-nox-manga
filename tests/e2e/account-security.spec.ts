import { createHmac } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

const screenshots = 'test-results/screenshots';
const isBenignUrl = (url: string) =>
  /favicon|analytics|googletagmanager|google-analytics|cloudflareinsights/i.test(url);

function base32Decode(secret: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const normalized = secret.toUpperCase().replace(/[\s=-]/g, '');
  let bits = '';
  for (const character of normalized) {
    const value = alphabet.indexOf(character);
    if (value === -1) throw new Error('Invalid Base32 TOTP secret');
    bits += value.toString(2).padStart(5, '0');
  }
  return Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
}

function totp(secret: string, timestamp = Date.now()) {
  const counter = Math.floor(timestamp / 30_000);
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secret)).update(bytes).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const value = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(value % 1_000_000).padStart(6, '0');
}

async function login(page: Page, email: string, password: string) {
  await page.goto('/entrar', { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole('button', { name: 'Entrar na Nox' }).click();
}

// TOTP codes are single-use (anti-replay): always move to a fresh 30s step.
let lastTotpStep = 0;
async function freshTotp(page: Page, secret: string) {
  let step = Math.floor(Date.now() / 30_000);
  if (step <= lastTotpStep) {
    await page.waitForTimeout((lastTotpStep + 1) * 30_000 - Date.now() + 800);
    step = Math.floor(Date.now() / 30_000);
  }
  lastTotpStep = step;
  return totp(secret, step * 30_000);
}

async function signOut(page: Page) {
  const status = await page.evaluate(async () => (await fetch('/api/auth/sign-out', { method: 'POST' })).status);
  expect(status).toBeLessThan(400);
  await page.goto('/entrar', { waitUntil: 'networkidle' });
}

async function newAuthenticatedContext(browser: Browser, email: string, password: string, origin: string, totpSecret?: string) {
  const context = await browser.newContext();
  await context.addCookies([{ name: 'nox-age-status', value: 'ADULT', url: origin }]);
  const page = await context.newPage();
  await login(page, email, password);
  if (totpSecret) await page.waitForSelector('input[name="code"]', { timeout: 6000 }).catch(() => {});
  if (totpSecret && (await page.locator('input[name="code"]').count())) {
    await page.locator('input[name="code"]').fill(await freshTotp(page, totpSecret));
    await page.getByRole('button', { name: /confirmar|verificar/i }).click();
  }
  await expect(page).toHaveURL(/\/biblioteca(?:\?|$)/);
  return { context, page };
}

test.describe('Account security', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ context }, testInfo) => {
    test.skip(
      !process.env.TEST_ACCOUNT_EMAIL || !process.env.TEST_ACCOUNT_PASSWORD,
      'Account security E2E requires TEST_ACCOUNT_EMAIL/TEST_ACCOUNT_PASSWORD.'
    );
    await context.addCookies([
      { name: 'nox-age-status', value: 'ADULT', url: new URL(testInfo.project.use.baseURL as string).origin }
    ]);
  });

  // Mailbox delivery is intentionally not asserted: this verifies only the request and unchanged account state.
  test('changes credentials, enforces 2FA, revokes sessions, and requests an email change', async ({
    browser,
    page
  }, testInfo) => {
    test.setTimeout(180_000);
    const email = process.env.TEST_ACCOUNT_EMAIL!;
    const originalPassword = process.env.TEST_ACCOUNT_PASSWORD!;
    const changedPassword = `${originalPassword}-2`;
    const origin = new URL(testInfo.project.use.baseURL as string).origin;
    const errors: string[] = [];
    const failures: string[] = [];
    const recordNetwork = (target: Page) => {
      target.on('console', (message) => {
        if (
          message.type() === 'error' &&
          !isBenignUrl(message.location().url) &&
          !/cloudflareinsights/.test(message.text()) &&
          // Browser-generated noise for resource loads (dev media proxy 502s, expected 4xx auth probes).
          !/Failed to load resource/.test(message.text())
        ) {
          errors.push(message.text());
        }
      });
      target.on('requestfailed', (request) => {
        if (request.failure()?.errorText !== 'net::ERR_ABORTED' && !isBenignUrl(request.url())) {
          failures.push(`${request.method()} ${request.url()}`);
        }
      });
      target.on('response', (response) => {
        if (response.status() >= 400 && !isBenignUrl(response.url())) {
          failures.push(`${response.status()} ${response.request().method()} ${response.url()}`);
        }
      });
    };
    recordNetwork(page);

    await login(page, email, originalPassword);
    await expect(page).toHaveURL(/\/biblioteca(?:\?|$)/);

    await page.goto('/me?tab=settings', { waitUntil: 'networkidle' });
    // The sessions heading carries a live counter inside the same <h3>, so its
    // accessible name is "Sessões ativas 1" whenever the account has sessions.
    for (const heading of ['Conta', 'Segurança', /^Sessões ativas(?: \d+)?$/]) {
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: `${screenshots}/account-security-settings-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${screenshots}/account-security-settings-mobile.png`, fullPage: true });

    await page.goto('/me?tab=privacidade', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Privacidade', exact: true })).toBeVisible();
    await expect(page.getByText('Ocultar capas adultas (+18)', { exact: true })).toBeVisible();
    await expect(page.locator('.toggle-row input[type="checkbox"]')).toHaveCount(6);
    await page.screenshot({ path: `${screenshots}/account-security-privacy-mobile.png`, fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: `${screenshots}/account-security-privacy-desktop.png`, fullPage: true });

    await page.goto('/me?tab=settings', { waitUntil: 'networkidle' });
    const passwordForm = page.locator('form[action="?/changePassword"]');
    await page.locator('summary').filter({ hasText: 'Alterar senha' }).click();
    await passwordForm.locator('input[name="currentPassword"]').fill(originalPassword);
    await passwordForm.locator('input[name="newPassword"]').fill(changedPassword);
    await passwordForm.locator('#password-confirm').fill(changedPassword);
    const changedPasswordResponse = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().includes('changePassword')
    );
    await passwordForm.getByRole('button', { name: 'Alterar senha' }).click();
    expect((await changedPasswordResponse).status()).toBe(200);
    await page.goto('/entrar', { waitUntil: 'networkidle' });
    await login(page, email, changedPassword);
    await expect(page).toHaveURL(/\/biblioteca(?:\?|$)/);
    await expect(page.locator('body')).not.toContainText(originalPassword);
    await expect(page.locator('body')).not.toContainText(changedPassword);
    await page.goto('/me?tab=settings', { waitUntil: 'networkidle' });
    await page.locator('summary').filter({ hasText: 'Alterar senha' }).click();
    await passwordForm.locator('input[name="currentPassword"]').fill(changedPassword);
    await passwordForm.locator('input[name="newPassword"]').fill(originalPassword);
    await passwordForm.locator('#password-confirm').fill(originalPassword);
    const restoredPasswordResponse = page.waitForResponse(
      (response) => response.request().method() === 'POST' && response.url().includes('changePassword')
    );
    await passwordForm.getByRole('button', { name: 'Alterar senha' }).click();
    expect((await restoredPasswordResponse).status()).toBe(200);
    await page.goto('/entrar', { waitUntil: 'networkidle' });
    await login(page, email, originalPassword);
    await expect(page).toHaveURL(/\/biblioteca(?:\?|$)/);
    await page.goto('/me?tab=settings', { waitUntil: 'networkidle' });
    await page.locator('summary').filter({ hasText: 'Alterar @usuário' }).click();

    const oldUsername = (await page.locator('details.disclosure').filter({ hasText: 'Alterar @usuário' }).getByText(/^Atual: @/).innerText()).replace('Atual: @', '');
    const newUsername = `qa_sec_${Date.now()}`;
    const usernameForm = page.locator('form[action="?/changeUsername"]');
    await usernameForm.locator('input[name="newUsername"]').fill(newUsername);
    await expect(usernameForm.getByText('Disponível', { exact: true })).toBeVisible();
    await usernameForm.locator('input[name="currentPassword"]').fill(originalPassword);
    await usernameForm.getByRole('button', { name: 'Alterar @usuário' }).click();
    const usernameFeedback = page.locator('.feedback.error, .feedback.success');
    await expect(usernameFeedback).toBeVisible({ timeout: 15000 });
    if (await usernameFeedback.getAttribute('role') === 'alert') {
      await expect(usernameFeedback).toContainText('Você poderá alterar seu @usuário novamente');
      test.skip(true, 'Username change is blocked by the real 30-day cooldown; clear QA history to exercise redirect coverage.');
    }
    await expect(page.locator('.feedback.success')).toContainText(`@${newUsername} salvo`);
    const oldProfile = await page.request.get(`/u/${oldUsername}`, { maxRedirects: 0 });
    expect(oldProfile.status()).toBe(200);
    // hooks.server.ts:378 rewrites every private response to
    // "private, no-cache, no-store, must-revalidate"; assert the guarantee that
    // matters (never publicly cacheable), not the exact value of that branch.
    const oldProfileCache = oldProfile.headers()['cache-control'] ?? '';
    expect(oldProfileCache).toMatch(/\bprivate\b/);
    expect(oldProfileCache).toMatch(/\bno-store\b/);
    expect(oldProfileCache).not.toMatch(/\bpublic\b/);

    await page.getByRole('button', { name: 'Ativar 2FA' }).click();
    const secret = await page.locator('#totp-secret').innerText();
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    // The start2fa action still invalidates data after rendering; wait for it so the form is not reset under us.
    await page.locator('[role="status"]').filter({ hasText: 'salvas' }).waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    const totpCode = await freshTotp(page, secret);
    await page.locator('#totp-code').fill(totpCode);
    await expect(page.locator('#totp-code')).toHaveValue(totpCode);
    await page.getByRole('button', { name: 'Confirmar 2FA' }).click();
    const recoveryCodes = (await page.locator('.recovery-modal pre').innerText()).split('\n').filter(Boolean);
    expect(recoveryCodes).toHaveLength(10);
    await page.getByRole('button', { name: 'Concluído' }).click();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.getByText('2FA ativo', { exact: true })).toBeVisible();

    await signOut(page);
    await login(page, email, originalPassword);
    await expect(page).toHaveURL(/\/entrar(?:\?|$)/);
    await expect(page.locator('input[name="code"]')).toBeVisible();
    await page.goto('/me', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/entrar/);
    await page.locator('input[name="code"]').fill('000000');
    await page.getByRole('button', { name: /confirmar|verificar/i }).click();
    await expect(page.getByRole('status')).toContainText('Código inválido');
    await page.goto('/me', { waitUntil: 'networkidle' });
    await expect(page).toHaveURL(/\/entrar/);
    await page.locator('input[name="code"]').fill(await freshTotp(page, secret));
    await page.getByRole('button', { name: /confirmar|verificar/i }).click();
    await expect(page).toHaveURL(/\/biblioteca(?:\?|$)/);

    await signOut(page);
    await login(page, email, originalPassword);
    await page.locator('input[name="code"]').fill(recoveryCodes[0]);
    await page.getByRole('button', { name: /confirmar|verificar/i }).click();
    await expect(page).toHaveURL(/\/biblioteca(?:\?|$)/);
    await signOut(page);
    await login(page, email, originalPassword);
    await page.locator('input[name="code"]').fill(recoveryCodes[0]);
    await page.getByRole('button', { name: /confirmar|verificar/i }).click();
    await expect(page.getByRole('status')).toContainText('Código inválido');

    // Anti-replay: a code is single-use, so wait for the next 30s step.
    await page.locator('input[name="code"]').fill(await freshTotp(page, secret));
    await page.getByRole('button', { name: /confirmar|verificar/i }).click();
    await expect(page).toHaveURL(/\/biblioteca(?:\?|$)/);
    const second = await newAuthenticatedContext(browser, email, originalPassword, origin, secret);
    recordNetwork(second.page);
    await page.goto('/me?tab=settings', { waitUntil: 'networkidle' });
    await expect(page.locator('.session-row')).toHaveCount(2);
    await expect(page.getByText('Este dispositivo', { exact: true })).toBeVisible();
    await expect(page.locator('.session-row').filter({ hasText: 'Este dispositivo' }).getByRole('button', { name: 'Encerrar' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Encerrar', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Encerrar sessão' }).click();
    await second.page.goto('/me', { waitUntil: 'networkidle' });
    await expect(second.page).toHaveURL(/\/entrar/);
    await second.context.close();

    await page.getByRole('button', { name: 'Desativar 2FA' }).click();
    const disableDialog = page.getByRole('dialog');
    await disableDialog.locator('input[name="currentPassword"]').fill(originalPassword);
    await disableDialog.locator('input[name="code"]').fill(await freshTotp(page, secret));
    await disableDialog.getByRole('button', { name: 'Desativar 2FA' }).click();
    await expect(page.locator('.feedback.success')).toContainText('Autenticação em duas etapas desativada');
    await expect(page.getByText('2FA ativo', { exact: true })).toHaveCount(0);

    const newEmail = `${email}.new`;
    await page.locator('summary').filter({ hasText: 'Alterar e-mail' }).click();
    const emailForm = page.locator('form[action="?/requestEmailChange"]');
    await emailForm.locator('input[name="newEmail"]').fill(newEmail);
    await emailForm.locator('input[name="currentPassword"]').fill(originalPassword);
    await emailForm.getByRole('button', { name: 'Solicitar alteração' }).click();
    await expect(page.locator('.feedback.success')).toContainText('Enviamos uma confirmação para o novo e-mail');
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('.settings-card').filter({ hasText: 'Alterar e-mail' })).toContainText('A confirmação será enviada para o novo endereço');

    expect(errors).toEqual([]);
    expect(failures.filter((failure) => !failure.includes('/entrar') && !failure.includes('/media/') && !failure.includes('/api/achievements/pending'))).toEqual([]);
  });
});
