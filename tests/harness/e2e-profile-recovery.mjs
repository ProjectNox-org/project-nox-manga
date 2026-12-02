import { createHmac } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { chromium } from 'playwright';

const BASE = 'http://127.0.0.1:5199';
const CAPTURE = '/tmp/opencode/brevo-capture/emails.jsonl';
const DB = 'postgresql://nox_dev:nox_dev_local@127.0.0.1:54331/project_nox_test';
const OLD = 'leitor.dev@example.invalid';
const PWD = 'NoxDevLocal123!';
const NEW = 'leitor.dev+recuperacao@example.invalid';
const SECRET = 'dev-e2e-auth-secret-aaaaaaaaaaaaaaaaaaaaaa';
const INTERNAL = 'test-internal-bridge';

const results = [];
const ok = (name, info = '') => { results.push({ name, pass: true, info }); console.log(`PASS ${name} ${info}`); };
const bad = (name, err) => { results.push({ name, pass: false, info: String(err).slice(0, 300) }); console.log(`FAIL ${name}: ${String(err).slice(0,300)}`); };
const b64u = (b) => Buffer.from(b).toString('base64url');
function signExpired(payload) {
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify(payload));
  const sig = createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}
function capturedEmails() {
  if (!existsSync(CAPTURE)) return [];
  return readFileSync(CAPTURE, 'utf8').trim().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
async function waitForEmail(pred, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = capturedEmails().find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('captured email not found within timeout');
}
const pool = new pg.Pool({ connectionString: DB });
// idempotent reset for re-runs against the same disposable DB
await pool.query('UPDATE auth.users SET email=$1, encrypted_password=crypt($3, gen_salt($$bf$$, 10)), updated_at=now(), email_confirmed_at=COALESCE(email_confirmed_at, now()) WHERE email IN ($1,$2)', [OLD, NEW, PWD]);
await pool.query('DELETE FROM public.account_email_outbox');
try { writeFileSync(CAPTURE, ''); } catch { /* ignore */ }

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addCookies([{ name: 'nox-age-status', value: 'ADULT', url: BASE }]);
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 200)); });

try {
  // 1) login with seeded fictional account
  await page.goto(`${BASE}/entrar`, { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').fill(OLD);
  await page.locator('input[name="password"]').fill(PWD);
  await page.getByRole('button', { name: /Entrar na Nox/i }).click();
  await page.waitForURL(/\/biblioteca/, { timeout: 20000 });
  ok('login seeded account', page.url());

  const { rows: urows } = await pool.query('SELECT id FROM auth.users WHERE email=$1', [OLD]);
  const userId = urows[0].id;

  // 2) request email change
  await page.goto(`${BASE}/me?tab=settings`, { waitUntil: 'networkidle' });
  await page.locator('summary').filter({ hasText: 'Alterar e-mail' }).click();
  const form = page.locator('form[action="?/requestEmailChange"]');
  await form.locator('input[name="newEmail"]').fill(NEW);
  await form.locator('input[name="currentPassword"]').fill(PWD);
  await form.getByRole('button', { name: /Solicitar alteração/i }).click();
  await page.locator('.feedback.success').filter({ hasText: /Enviamos uma confirmação/i }).waitFor({ timeout: 20000 });
  ok('request email change accepted');

  // 3) capture the confirmation email from the LOCAL HTTP stub
  const mail = await waitForEmail((e) => e.body?.to?.[0]?.email === NEW && /confirm-email\?token=/.test(JSON.stringify(e.body)));
  const link = (JSON.stringify(mail.body.htmlContent || '') + ' ' + JSON.stringify(mail.body.textContent || '')).match(/http:\/\/127\.0\.0\.1:5199\/auth\/confirm-email\?token=[A-Za-z0-9._%-]+/)?.[0]
    || (mail.body.htmlContent || '').match(/\/auth\/confirm-email\?token=[A-Za-z0-9._%-]+/)?.[0];
  if (!link) throw new Error('no confirm link in captured email');
  ok('captured email_change link over local HTTP', 'to=' + mail.body.to[0].email);

  // 4) open link and confirm in the browser
  await page.goto(link.startsWith('http') ? link : BASE + link, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /Confirmar troca de e-mail/i }).click();
  await page.waitForURL(/state=done/, { timeout: 20000 });
  const bodyText = await page.locator('body').innerText();
  if (!/E-mail atualizado/i.test(bodyText)) throw new Error('done page missing');
  ok('confirmed change in browser -> state=done');

  // 5) DB: email changed and all sessions revoked
  const { rows: after } = await pool.query('SELECT email FROM auth.users WHERE id=$1', [userId]);
  if (after[0].email !== NEW) throw new Error('email not updated in DB: ' + after[0].email);
  ok('DB email updated', after[0].email);
  const { rows: sess } = await pool.query('SELECT count(*)::int AS n FROM public.member_sessions WHERE user_id=$1 AND revoked_at IS NULL', [userId]);
  if (sess[0].n !== 0) throw new Error('active sessions remain: ' + sess[0].n);
  ok('all sessions revoked');

  // old session cookie must no longer authenticate
  await page.goto(`${BASE}/me`, { waitUntil: 'networkidle' });
  if (!/\/entrar/.test(page.url())) throw new Error('revoked session still authenticated: ' + page.url());
  ok('revoked session redirected to /entrar');

  // 6) drain outbox through the real internal endpoint -> local HTTP stub
  const drain = await fetch(`${BASE}/api/internal/email-processor?limit=10`, { method: 'POST', headers: { authorization: `Bearer ${INTERNAL}` } });
  const drainJson = await drain.json().catch(() => ({}));
  ok('internal email-processor drained', 'status=' + drain.status + ' body=' + JSON.stringify(drainJson).slice(0,160));
  const notice = await waitForEmail((e) => e.body?.to?.[0]?.email === OLD && /email-change-notice/.test(JSON.stringify(e.body)), 20000);
  const masked = NEW[0] + '***@' + NEW.split('@')[1];
  const noticeJson = JSON.stringify(notice.body);
  if (!noticeJson.includes(masked)) throw new Error('notice does not contain masked address ' + masked);
  if (noticeJson.includes(NEW)) throw new Error('notice leaks the new address');
  ok('outbox notice delivered to OLD address with masked new', notice.body.subject);

  // 7) replay: re-submit the same token -> rejected, email unchanged
  await page.goto(link.startsWith('http') ? link : BASE + link, { waitUntil: 'networkidle' });
  const replayBtn = page.getByRole('button', { name: /Confirmar troca de e-mail/i });
  if (await replayBtn.count()) await replayBtn.click();
  await page.waitForURL(/state=(invalid|error)/, { timeout: 20000 });
  const loc = page.url();
  const { rows: afterReplay } = await pool.query('SELECT email FROM auth.users WHERE id=$1', [userId]);
  if (afterReplay[0].email !== NEW) throw new Error('replay changed email');
  ok('replay rejected, email unchanged', loc);

  // 8) expiry: expired but signed token -> invalid
  const expired = signExpired({ sub: userId, email: 'x@example.invalid', old_email: NEW, fp: 'stale', type: 'email_change', iat: 1, exp: 2 });
  const expRes = await context.request.get(`${BASE}/auth/confirm-email?token=${encodeURIComponent(expired)}`, { maxRedirects: 0 });
  const expLoc = expRes.headers()['location'] || '';
  const expBody = await expRes.text().catch(() => '');
  const expiredRejected = /state=invalid/.test(expLoc) || /Link inválido/i.test(expBody);
  if (!expiredRejected) throw new Error('expired token not rejected: ' + expLoc);
  const { rows: afterExp } = await pool.query('SELECT email FROM auth.users WHERE id=$1', [userId]);
  if (afterExp[0].email !== NEW) throw new Error('expired token changed email');
  ok('expired token rejected, email unchanged');

  // 9) password reset via emailed link (mode recuperar -> confirm -> redefinir)
  const NEWPWD = 'NovaSenhaRecuperada123!';
  await page.goto(`${BASE}/recuperar`, { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').first().fill(NEW);
  await page.getByRole('button', { name: /Enviar Link de Recupera/i }).click();
  await page.locator('.feedback.success, [role="status"]').filter({ hasText: /receber[aá] um link/i }).first().waitFor({ timeout: 20000 });
  const rec = await waitForEmail((e) => /password-recovery/.test(JSON.stringify(e.body)) && /type=recovery/.test(JSON.stringify(e.body)));
  const recToken = JSON.stringify(rec.body).match(/token_hash=([A-Za-z0-9._~-]+)/)?.[1];
  if (!recToken) throw new Error('no recovery token in captured email');
  await page.goto(`${BASE}/auth/confirm?token_hash=${encodeURIComponent(recToken)}&type=recovery`, { waitUntil: 'networkidle' });
  await page.waitForURL(/\/redefinir/, { timeout: 20000 });
  await page.locator('input[name="password"]').fill(NEWPWD);
  await page.locator('form button[type="submit"]').first().click();
  await page.waitForTimeout(2000);
  ok('recovery link accepted -> /redefinir submitted', page.url());
  await page.goto(`${BASE}/entrar`, { waitUntil: 'networkidle' });
  await page.locator('input[name="email"]').fill(NEW);
  await page.locator('input[name="password"]').fill(NEWPWD);
  await page.getByRole('button', { name: /Entrar na Nox/i }).click();
  await page.waitForURL(/\/biblioteca/, { timeout: 20000 });
  ok('login with the reset password');
} catch (e) {
  bad('E2E flow', e?.message || e);
} finally {
  await browser.close();
  await pool.end();
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\nSUMMARY pass=${results.length - failed} fail=${failed}`);
  process.exitCode = failed ? 1 : 0;
}
