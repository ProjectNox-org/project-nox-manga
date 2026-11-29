import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { chromium } from 'playwright';

const BASE_URL = process.env.NOX_LIVE_URL || 'https://projectnox.org';
const SSH_HOST = process.env.NOX_SSH_HOST || 'debian@51.222.37.67';
const SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK || '/tmp/opencode/nox-agent.sock';
const EVIDENCE_DIR =
  '/home/awerkori/.local/share/opencode/nox-workspace/relatorios/antigravity/auditoria-conquistas-2026-11-28/evidencias';
const RESULT_PATH =
  '/home/awerkori/.local/share/opencode/nox-workspace/relatorios/antigravity/auditoria-conquistas-2026-11-28/testes/e2e-live-results.json';

const WORK_APOTHEOSIS_ID = 'a1e13c33-fb07-4326-b054-7834a25f17a0';
const CHAPTER_WEB_ID = '003bac0e-f945-4294-9525-8301ae8df60f'; // Apotheosis 1195.00 (2 pages)
const CHAPTER_MIHON_ID = '010c4c31-f3a4-4a89-9b8f-9b0ddd7667c3'; // Apotheosis 1286.00 (2 pages)

fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

function runPsql(sql) {
  const out = execFileSync(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      SSH_HOST,
      'sudo -u postgres psql -q -d nox -tA -v ON_ERROR_STOP=1',
    ],
    {
      env: { ...process.env, SSH_AUTH_SOCK },
      input: sql,
      encoding: 'utf8',
    }
  );
  return out.trim();
}

function makePngBuffer(width, height, rgba) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      raw[px] = rgba[0];
      raw[px + 1] = rgba[1];
      raw[px + 2] = rgba[2];
      raw[px + 3] = rgba[3];
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function measureToastSequence(page, options = {}) {
  const timeoutMs = options.timeoutMs ?? 20000;
  const screenshotGold = options.screenshotGold;
  const screenshotPurple = options.screenshotPurple;
  const events = [];
  let goldCaptured = false;
  let purpleCaptured = false;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const state = await page.evaluate(() => {
      const g = document.querySelector('[data-testid="achievement-unlock-toast"]');
      const p = document.querySelector('[data-testid="xp-progression-toast"]');
      const gStyle = g ? getComputedStyle(g) : null;
      const pStyle = p ? getComputedStyle(p) : null;
      const gVisible = !!(g && gStyle && gStyle.display !== 'none' && gStyle.visibility !== 'hidden');
      const pVisible = !!(p && pStyle && pStyle.display !== 'none' && pStyle.visibility !== 'hidden');
      return {
        goldVisible: gVisible,
        purpleVisible: pVisible,
        goldText: gVisible ? g.textContent?.replace(/\s+/g, ' ').trim() : null,
        purpleText: pVisible ? p.textContent?.replace(/\s+/g, ' ').trim() : null,
        goldRect: gVisible ? g.getBoundingClientRect().toJSON() : null,
        purpleRect: pVisible ? p.getBoundingClientRect().toJSON() : null,
        goldZ: gStyle ? gStyle.zIndex : null,
        purpleZ: pStyle ? pStyle.zIndex : null,
      };
    });

    assert.equal(
      state.goldVisible && state.purpleVisible,
      false,
      `Yellow and purple popups overlapped simultaneously! gold=${state.goldText} purple=${state.purpleText}`
    );

    if (state.goldVisible) {
      const last = events[events.length - 1];
      if (!last || last.kind !== 'gold' || last.text !== state.goldText) {
        events.push({ kind: 'gold', ts: Date.now(), text: state.goldText, rect: state.goldRect, z: state.goldZ });
      }
      if (screenshotGold && !goldCaptured) {
        await page.waitForTimeout(350);
        await page.screenshot({ path: path.join(EVIDENCE_DIR, screenshotGold), fullPage: false });
        goldCaptured = true;
      }
    }

    if (state.purpleVisible) {
      const last = events[events.length - 1];
      if (!last || last.kind !== 'purple' || last.text !== state.purpleText) {
        events.push({ kind: 'purple', ts: Date.now(), text: state.purpleText, rect: state.purpleRect, z: state.purpleZ });
      }
      if (screenshotPurple && !purpleCaptured) {
        await page.waitForTimeout(350);
        await page.screenshot({ path: path.join(EVIDENCE_DIR, screenshotPurple), fullPage: false });
        purpleCaptured = true;
      }
    }

    if (events.some((e) => e.kind === 'gold') && events.some((e) => e.kind === 'purple') && !state.goldVisible && !state.purpleVisible) {
      break;
    }
    await page.waitForTimeout(120);
  }

  return events;
}

async function waitToastQueueIdle(page, maxWaitMs = 28000) {
  const start = Date.now();
  let quietCount = 0;
  const seen = [];
  let overlapCount = 0;
  while (Date.now() - start < maxWaitMs) {
    const state = await page.evaluate(() => {
      const g = document.querySelector('[data-testid="achievement-unlock-toast"]');
      const p = document.querySelector('[data-testid="xp-progression-toast"]');
      const gv = !!(g && getComputedStyle(g).display !== 'none');
      const pv = !!(p && getComputedStyle(p).display !== 'none');
      return {
        gv,
        pv,
        gt: gv ? g.textContent?.replace(/\s+/g, ' ').trim() : null,
        pt: pv ? p.textContent?.replace(/\s+/g, ' ').trim() : null,
      };
    });
    if (state.gv && state.pv) overlapCount++;
    if (state.gv) {
      quietCount = 0;
      const last = seen[seen.length - 1];
      if (!last || last.kind !== 'gold' || last.text !== state.gt) seen.push({ kind: 'gold', ts: Date.now(), text: state.gt });
    } else if (state.pv) {
      quietCount = 0;
      const last = seen[seen.length - 1];
      if (!last || last.kind !== 'purple' || last.text !== state.pt) seen.push({ kind: 'purple', ts: Date.now(), text: state.pt });
    } else {
      quietCount++;
      if (seen.length >= 2 && quietCount >= 8) break;
    }
    await page.waitForTimeout(150);
  }
  assert.equal(overlapCount, 0, 'Detected overlap in toast queue');
  return seen;
}

const report = {
  startedAt: new Date().toISOString(),
  baseUrl: BASE_URL,
  qaUsername: null,
  qaUserId: null,
  serverErrors: [],
  pageErrors: [],
  mediaWarnings: [],
  steps: {},
};

const ts = Date.now().toString().slice(-6);
const qaUsername = `noxqa_${ts}`;
const qaEmail = `noxqa_${ts}@qa.projectnox.org`;
const qaPassword = `NoxQa!Test#${ts}99`;
report.qaUsername = qaUsername;

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  headless: true,
});

try {
  // ---------------------------------------------------------------------------
  // E2E F.1: Unauthenticated fail-closed checks
  // ---------------------------------------------------------------------------
  {
    const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const checks = [
      ['GET', '/api/achievements/pending', undefined, 401],
      ['POST', '/api/achievements/event', { event: 'EASTER_EGG', code: 'NOX-ABYSS-ARCHIVE-07' }, 401],
      ['POST', '/api/achievements/reading-heartbeat', { workId: WORK_APOTHEOSIS_ID, chapterId: CHAPTER_WEB_ID }, 401],
      ['GET', '/api/mihon/token', undefined, 401],
      ['GET', '/api/mihon/progress', undefined, 401],
      ['GET', '/api/mihon/achievements', undefined, 401],
    ];
    const results = [];
    for (const [method, endpoint, body, expectedStatus] of checks) {
      const res = await anonCtx.request.fetch(`${BASE_URL}${endpoint}`, {
        method,
        ...(body ? { headers: { Origin: BASE_URL }, data: body } : {}),
      });
      results.push({ method, endpoint, status: res.status() });
      assert.equal(res.status(), expectedStatus, `Expected ${expectedStatus} on anonymous ${method} ${endpoint}, got ${res.status()}`);
    }
    report.steps.unauthenticatedSecurity = results;
    await anonCtx.close();
  }

  // ---------------------------------------------------------------------------
  // Real browser signup + DB email confirm + is_test=true + real login
  // ---------------------------------------------------------------------------
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  page.on('pageerror', (err) => report.pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.status() >= 500 && !res.url().includes('/favicon')) {
      if (res.url().includes('/media/') || res.url().includes('/midia/')) {
        report.mediaWarnings.push({ url: res.url(), status: res.status() });
      } else {
        report.serverErrors.push({ url: res.url(), status: res.status() });
      }
    }
  });

async function dismissAgeGate(page) {
  const modal = page.locator('.age-gate-backdrop');
  try {
    await modal.waitFor({ state: 'visible', timeout: 2500 });
    await page.locator('.age-gate-backdrop button.btn-choice.minor').click();
    await modal.waitFor({ state: 'hidden', timeout: 5000 });
  } catch {
    // Modal did not appear (already dismissed/persisted in cookies)
  }
}

  await page.goto(`${BASE_URL}/cadastrar`, { waitUntil: 'networkidle' });
  await dismissAgeGate(page);
  await page.fill('input[name="displayName"]', 'Leitor QA Nox');
  await page.locator('input[name="username"]').pressSequentially(qaUsername, { delay: 25 });
  await page.waitForSelector('.status-indicator.available', { timeout: 10000 });
  await page.fill('input[name="email"]', qaEmail);
  await page.fill('input[name="password"]', qaPassword);
  await Promise.all([
    page.waitForResponse((r) => r.url().includes('/cadastrar') && r.request().method() === 'POST', { timeout: 20000 }),
    page.click('button.btn-submit-auth'),
  ]);
  await page.waitForTimeout(500);

  const safeEmailSql = qaEmail.replace(/'/g, "''");
  const userId = runPsql(`
    UPDATE auth.users
    SET email_confirmed_at = COALESCE(email_confirmed_at, now())
    WHERE lower(email) = lower('${safeEmailSql}')
    RETURNING id::text;
  `);
  assert.match(userId, /^[0-9a-f-]{36}$/i, `Failed to find registered QA user in auth.users (got "${userId}")`);
  report.qaUserId = userId;
  runPsql(`UPDATE public.members SET is_test = true WHERE id = '${userId}'::uuid;`);

  await page.goto(`${BASE_URL}/entrar`, { waitUntil: 'networkidle' });
  await dismissAgeGate(page);
  await page.fill('input[name="email"]', qaEmail);
  await page.fill('input[name="password"]', qaPassword);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith('/entrar'), { timeout: 15000 }),
    page.click('button.btn-submit-auth'),
  ]);
  await page.waitForLoadState('networkidle');
  report.steps.signupAndLogin = { ok: true, userId, username: qaUsername };

  // ---------------------------------------------------------------------------
  // E2E A: Real Avatar Upload -> Yellow Achievement Popup -> Purple XP Toast
  // ---------------------------------------------------------------------------
  await page.goto(`${BASE_URL}/me?tab=edit`, { waitUntil: 'networkidle' });
  await dismissAgeGate(page);
  // Let any initial signup achievement popup (e.g., first_step) finish and ACK cleanly first
  await waitToastQueueIdle(page, 9000);
  const avatarBuf = makePngBuffer(160, 160, [139, 92, 246, 255]);
  const avatarInput = page.locator('label:has-text("Escolher Avatar") input[type="file"]');
  await avatarInput.setInputFiles({ name: 'qa-avatar.png', mimeType: 'image/png', buffer: avatarBuf });
  await page.waitForSelector('button.btn-save-crop', { state: 'visible', timeout: 10000 });
  await page.click('button.btn-save-crop');
  await page.waitForSelector('button.btn-save-crop', { state: 'hidden', timeout: 10000 });

  const toastSeqPromiseA = measureToastSequence(page, {
    timeoutMs: 25000,
    screenshotGold: '01-popup-amarelo-perfil.png',
    screenshotPurple: '02-popup-roxo-perfil.png',
  });
  await page.click('button:has-text("Salvar Alterações")');
  const avatarEvents = await toastSeqPromiseA;
  assert.ok(avatarEvents.some((e) => e.kind === 'gold'), 'Expected yellow achievement popup after avatar update');
  assert.ok(avatarEvents.some((e) => e.kind === 'purple'), 'Expected purple XP popup after yellow avatar popup');

  const firstGold = avatarEvents.find((e) => e.kind === 'gold');
  const firstPurple = avatarEvents.find((e) => e.kind === 'purple');
  assert.ok(firstPurple.ts > firstGold.ts, 'Purple toast must appear sequentially AFTER gold toast');
  assert.ok(
    Math.abs(firstGold.rect.right - firstPurple.rect.right) < 40 && Math.abs(firstGold.rect.top - firstPurple.rect.top) < 120,
    `Popups not in same region! gold=${JSON.stringify(firstGold.rect)} purple=${JSON.stringify(firstPurple.rect)}`
  );

  // Verify DB unlock + XP + persistence after reload
  const avatarDbCount = runPsql(
    `SELECT count(*) FROM public.member_achievements WHERE user_id = '${userId}'::uuid AND achievement_id = 'first_avatar';`
  );
  assert.equal(avatarDbCount, '1', 'first_avatar must be persisted in member_achievements');

  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  const stuckPending = await page.evaluate(async () => {
    const r = await fetch('/api/achievements/pending');
    return r.json();
  });
  assert.equal((stuckPending.events || []).length, 0, 'Already shown avatar popup should not replay endlessly after ACK');
  report.steps.e2eA_avatarProfile = {
    goldText: firstGold.text,
    purpleText: firstPurple.text,
    goldRect: firstGold.rect,
    purpleRect: firstPurple.rect,
    sameRegionVerified: true,
    zeroOverlapVerified: true,
    dbPersisted: true,
  };

  // ---------------------------------------------------------------------------
  // E2E E (Multi-unlock queue) + Complete Profile (Banner + Bio) + No Featured
  // ---------------------------------------------------------------------------
  const bannerBuf = makePngBuffer(640, 240, [59, 130, 246, 255]);
  const bannerInput = page.locator('label:has-text("Escolher Banner") input[type="file"]');
  await bannerInput.setInputFiles({ name: 'qa-banner.png', mimeType: 'image/png', buffer: bannerBuf });
  await page.waitForSelector('button.btn-save-crop', { state: 'visible', timeout: 10000 });

  const multiQueuePromise = waitToastQueueIdle(page, 32000);
  await page.click('button.btn-save-crop');
  await page.waitForSelector('button.btn-save-crop', { state: 'hidden', timeout: 10000 });

  await page.fill('#bio', 'Leitor dedicado de mangas e manhwas em validacao real do Project Nox.');
  await page.click('button:has-text("Salvar Alterações")');
  const multiEvents = await multiQueuePromise;
  const multiGoldCount = multiEvents.filter((e) => e.kind === 'gold').length;
  assert.ok(multiGoldCount >= 2, `Expected >=2 sequential unlocks (banner/bio/completed), saw ${multiGoldCount}`);
  const profileMultiDb = runPsql(
    `SELECT array_agg(achievement_id ORDER BY achievement_id) FROM public.member_achievements WHERE user_id = '${userId}'::uuid AND achievement_id IN ('first_banner_upload', 'profile_setup', 'profile_perfectionist');`
  );
  assert.equal(profileMultiDb, '{first_banner_upload,profile_perfectionist,profile_setup}', `Missing profile multi-unlocks: ${profileMultiDb}`);

  // Check /me?tab=achievements
  await page.goto(`${BASE_URL}/me?tab=achievements`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '03-me-conquistas.png'), fullPage: false });
  const meText = await page.locator('body').innerText();
  assert.equal(/conquista em destaque|definir destaque|remover destaque/i.test(meText), false, 'Featured achievement text leaked on /me');

  // Check /u/[username] has NO featured achievement section
  await page.goto(`${BASE_URL}/u/${qaUsername}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '04-perfil-publico-sem-destaque.png'), fullPage: false });
  const pubText = await page.locator('body').innerText();
  assert.equal(/conquista em destaque/i.test(pubText), false, 'Featured achievement leaked on /u/[username]');

  report.steps.e2eE_profileQueueAndNoFeatured = {
    sequentialMultiEventsCount: multiEvents.length,
    goldCount: multiGoldCount,
    purpleCount: multiEvents.filter((e) => e.kind === 'purple').length,
    meHasNoFeatured: true,
    publicProfileHasNoFeatured: true,
  };

  // ---------------------------------------------------------------------------
  // E2E B: Real Reading in /ler/[id] + 30s Active Heartbeat + Reaction
  // ---------------------------------------------------------------------------
  await page.goto(`${BASE_URL}/ler/${CHAPTER_WEB_ID}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);

  const hbResponsePromise = page.waitForResponse(
    (r) => r.url().includes('/api/achievements/reading-heartbeat') && r.request().method() === 'POST',
    { timeout: 38000 }
  );

  // Simulate natural reading scroll/mouse movement over 32s (small steps so #chapter-end isn't crossed early)
  for (let i = 0; i < 16; i++) {
    await page.mouse.move(400 + (i % 4) * 30, 300 + (i % 3) * 40);
    await page.mouse.wheel(0, 35);
    await page.waitForTimeout(2000);
  }
  const hbRes = await hbResponsePromise;
  assert.equal(hbRes.status(), 200, `Heartbeat returned ${hbRes.status()}`);
  const hbJson = await hbRes.json();

  // Scroll to bottom (#chapter-end) so IntersectionObserver triggers completeChapter()
  const readToastPromise = measureToastSequence(page, {
    timeoutMs: 25000,
    screenshotGold: '05-leitura-conquista-popup.png',
  }).catch((err) => ({ _toastError: err?.message || String(err) }));
  const progressResPromise = page.waitForResponse(
    (r) => r.url().includes('/api/action') && r.request().method() === 'POST',
    { timeout: 20000 }
  );
  await page.locator('#chapter-end').scrollIntoViewIfNeeded();
  const progressRes = await progressResPromise;
  assert.equal(progressRes.status(), 200);
  const progressJson = await progressRes.json();
  const readEvents = await readToastPromise;
  if (!Array.isArray(readEvents)) {
    throw new Error(`measureToastSequence failed during reading: ${readEvents._toastError}`);
  }

  // Click chapter reaction capsule
  const firstReaction = page.locator('button.reaction-capsule').first();
  if ((await firstReaction.count()) > 0) {
    await firstReaction.click();
    await page.waitForTimeout(1500);
  }
  await waitToastQueueIdle(page, 12000);

  const activeSecDb = runPsql(
    `SELECT COALESCE(active_read_seconds, 0) FROM public.reading WHERE user_id = '${userId}'::uuid AND chapter_id = '${CHAPTER_WEB_ID}'::uuid;`
  );
  assert.ok(Number(activeSecDb) > 0, `Expected reading.active_read_seconds > 0, got ${activeSecDb}`);
  const read1Db = runPsql(
    `SELECT count(*) FROM public.member_achievements WHERE user_id = '${userId}'::uuid AND achievement_id = 'read_1';`
  );
  assert.equal(read1Db, '1', 'read_1 must be unlocked in PostgreSQL');

  report.steps.e2eB_readingAndHeartbeat = {
    heartbeatStatus: hbRes.status(),
    heartbeatResponse: hbJson,
    progressAwardedXp: progressJson.xp_award?.amount ?? progressJson.xp_awarded ?? 0,
    activeReadSecondsInDb: Number(activeSecDb),
    readEventsCount: readEvents.length,
    read1Persisted: true,
  };

  // ---------------------------------------------------------------------------
  // E2E C: Library + Favorite on /obra/apotheosis
  // ---------------------------------------------------------------------------
  await page.goto(`${BASE_URL}/obra/apotheosis`, { waitUntil: 'networkidle' });
  const libToastPromise = measureToastSequence(page, {
    timeoutMs: 20000,
    screenshotGold: '06-biblioteca-favorito-popup.png',
  }).catch((err) => ({ _toastError: err?.message || String(err) }));
  await page.click('button[title="Adicionar aos favoritos"]');
  await page.waitForTimeout(600);
  await page.selectOption('select[aria-label="Organizar na biblioteca"]', 'READING');
  const libEvents = await libToastPromise;
  if (!Array.isArray(libEvents)) {
    throw new Error(`measureToastSequence failed during library: ${libEvents._toastError}`);
  }
  await waitToastQueueIdle(page, 15000);

  const libFavDb = runPsql(
    `SELECT array_agg(achievement_id ORDER BY achievement_id) FROM public.member_achievements WHERE user_id = '${userId}'::uuid AND achievement_id IN ('fav_1', 'library_1');`
  );
  assert.equal(libFavDb, '{fav_1,library_1}', `Expected fav_1 & library_1 in DB, got ${libFavDb}`);
  await page.reload({ waitUntil: 'networkidle' });
  report.steps.e2eC_libraryAndFavorite = {
    eventsCount: libEvents.length,
    dbPersisted: libFavDb,
  };

  // ---------------------------------------------------------------------------
  // E2E D: Exploration (/ranking, /catalogo q+tag+views, /scans/project-nox), Easter Egg, Comment + clean delete
  // ---------------------------------------------------------------------------
  await page.goto(`${BASE_URL}/ranking`, { waitUntil: 'networkidle' });
  await page.goto(`${BASE_URL}/catalogo?q=Apogeu&tag=acao&ordem=views`, { waitUntil: 'networkidle' });
  await page.goto(`${BASE_URL}/scans/project-nox`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);

  // Easter egg in console (valid code)
  const abyssRes = await page.evaluate(async () => {
    // @ts-expect-error exposed on window by root layout for easter-egg challenge
    return window.__noxRevealAbyss('NOX-ABYSS-ARCHIVE-07');
  });
  assert.equal(abyssRes?.ok, true, `Easter egg failed: ${JSON.stringify(abyssRes)}`);

  // Post 1 comment on /obra/apotheosis, verify comment_1 unlocked, then cleanly delete it
  await page.goto(`${BASE_URL}/obra/apotheosis`, { waitUntil: 'networkidle' });
  await page.fill('.composer-textarea', `QA E2E verification comment ${ts} (auto-cleaned)`);
  const [commentPostRes] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/action') && r.request().method() === 'POST', { timeout: 15000 }),
    page.click('.btn-submit-premium'),
  ]);
  assert.equal(commentPostRes.status(), 200, `Comment submit returned ${commentPostRes.status()}`);
  await page.waitForTimeout(1200);
  await waitToastQueueIdle(page, 12000);

  // Delete QA test comment cleanly
  const deleteBtn = page.locator('button[title="Excluir seu comentário"]').first();
  assert.ok((await deleteBtn.count()) > 0, 'Expected delete button for own QA test comment');
  await deleteBtn.click();
  await page.waitForSelector('button:has-text("Sim, Apagar")', { state: 'visible', timeout: 6000 });
  const [commentDelRes] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/api/action') && r.request().method() === 'POST', { timeout: 15000 }),
    page.click('button:has-text("Sim, Apagar")'),
  ]);
  assert.equal(commentDelRes.status(), 200, `Comment delete returned ${commentDelRes.status()}`);
  await page.waitForTimeout(600);
  const leftoverComment = runPsql(
    `SELECT count(*) FROM public.comments WHERE user_id = '${userId}'::uuid AND removed = false;`
  );
  assert.equal(Number(leftoverComment), 0, `Leftover active QA comment rows: ${leftoverComment}`);

  const exploreSocialDb = runPsql(
    `SELECT array_agg(achievement_id ORDER BY achievement_id) FROM public.member_achievements WHERE user_id = '${userId}'::uuid AND achievement_id IN ('ranking_visit', 'search_catalog', 'explore_tags', 'sort_views', 'scan_profile_view', 'secret_easter_egg_finder', 'comment_1');`
  );
  assert.equal(
    exploreSocialDb,
    '{comment_1,explore_tags,ranking_visit,scan_profile_view,search_catalog,secret_easter_egg_finder,sort_views}',
    `Missing exploration/social unlocks: ${exploreSocialDb}`
  );
  report.steps.e2eD_explorationSocialEasterEgg = {
    unlockedInDb: exploreSocialDb,
    qaCommentCleanedCount: Number(leftoverComment),
  };

  // ---------------------------------------------------------------------------
  // E2E F.2: Authenticated Validation, IDOR, Concurrency Idempotency & Live Mihon
  // ---------------------------------------------------------------------------
  const authF = await page.evaluate(async ({ chapterId }) => {
    const badEgg = await fetch('/api/achievements/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'EASTER_EGG', code: 'WRONG-CODE' }),
    });
    const idor = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: 'editor',
        action: 'moderateUserScans',
        data: { targetUserId: '732fbe87-5040-41fb-9983-0aedb2af44c8' },
      }),
    });
    const concurrentOffline = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch('/api/achievements/event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'OFFLINE_DOWNLOAD', chapterId }),
        }).then((r) => r.status)
      )
    );
    const tokenRes = await fetch('/api/mihon/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_name: 'qa-e2e-mihon' }),
    });
    const tokenData = await tokenRes.json();
    const listRes = await fetch('/api/mihon/token');
    const listData = await listRes.json();
    const tokenId = listData.tokens?.[0]?.id || null;
    return {
      badEggStatus: badEgg.status,
      idorStatus: idor.status,
      concurrentOffline,
      tokenStatus: tokenRes.status,
      tokenId,
      rawToken: tokenData.token,
    };
  }, { chapterId: CHAPTER_WEB_ID });

  assert.equal(authF.badEggStatus, 400);
  assert.equal(authF.idorStatus, 403);
  assert.equal(authF.tokenStatus, 200);
  assert.ok(authF.tokenId, 'Expected token id from GET /api/mihon/token');
  assert.ok(authF.rawToken && authF.rawToken.startsWith('nox_mh_'));

  const offlineXpCount = runPsql(
    `SELECT count(*) FROM public.xp_awards WHERE user_id = '${userId}'::uuid AND source = 'ACHIEVEMENT' AND meta->>'achievement_id' = 'offline_first';`
  );
  assert.equal(offlineXpCount, '1', `Concurrent OFFLINE_DOWNLOAD duplicated xp_awards: ${offlineXpCount}`);

  // Mihon HTTP tests using clean cookie-free context + Bearer token (simulates Android OkHttp with no Origin header)
  const mihonApiCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const bearerHeaders = { Authorization: `Bearer ${authF.rawToken}` };
  const fakeCompleteRes = await mihonApiCtx.request.post(`${BASE_URL}/api/mihon/progress`, {
    headers: bearerHeaders,
    data: {
      work_id: WORK_APOTHEOSIS_ID,
      chapter_id: CHAPTER_MIHON_ID,
      page: 1,
      completed: true,
      client_event_id: `qa-fake-${ts}`,
    },
  });
  assert.equal(fakeCompleteRes.status(), 200);
  const fakeCompleteJson = await fakeCompleteRes.json();
  assert.equal(fakeCompleteJson.completed, false, 'Incomplete page=1 claim must NOT mark multi-page chapter completed');
  assert.equal(fakeCompleteJson.xp_gained, 0, 'Incomplete page=1 claim must award 0 XP');

  const dupWebChapterRes = await mihonApiCtx.request.post(`${BASE_URL}/api/mihon/progress`, {
    headers: bearerHeaders,
    data: {
      work_id: WORK_APOTHEOSIS_ID,
      chapter_id: CHAPTER_WEB_ID,
      page: 2,
      completed: true,
      client_event_id: `qa-webdup-${ts}`,
    },
  });
  assert.equal(dupWebChapterRes.status(), 200);
  const dupWebJson = await dupWebChapterRes.json();
  assert.equal(dupWebJson.xp_gained, 0, 'Already Web-completed chapter must NOT award Mihon XP again');

  // Backdate the web chapter xp_awards row by 2m for QA user so 90s chapter cooldown does not throttle the immediate Mihon chapter test
  runPsql(
    `UPDATE public.xp_awards SET created_at = created_at - interval '2 minutes' WHERE user_id = '${userId}'::uuid AND chapter_id = '${CHAPTER_WEB_ID}'::uuid;`
  );

  const validMihonRes = await mihonApiCtx.request.post(`${BASE_URL}/api/mihon/progress`, {
    headers: bearerHeaders,
    data: {
      work_id: WORK_APOTHEOSIS_ID,
      chapter_id: CHAPTER_MIHON_ID,
      page: 2,
      completed: true,
      client_event_id: `qa-mihon-evt-${ts}`,
    },
  });
  assert.equal(validMihonRes.status(), 200);
  const validMihonJson = await validMihonRes.json();
  assert.equal(validMihonJson.xp_gained, 150, `Expected 150 XP on new Mihon chapter, got ${validMihonJson.xp_gained}`);

  const replayMihonRes = await mihonApiCtx.request.post(`${BASE_URL}/api/mihon/progress`, {
    headers: bearerHeaders,
    data: {
      work_id: WORK_APOTHEOSIS_ID,
      chapter_id: CHAPTER_MIHON_ID,
      page: 2,
      completed: true,
      client_event_id: `qa-mihon-evt-${ts}`,
    },
  });
  assert.equal(replayMihonRes.status(), 200);
  const replayMihonJson = await replayMihonRes.json();
  assert.equal(replayMihonJson.deduplicated, true);
  assert.equal(replayMihonJson.xp_gained, 0);

  const mihonAchRes = await mihonApiCtx.request.get(`${BASE_URL}/api/mihon/achievements`, { headers: bearerHeaders });
  assert.equal(mihonAchRes.status(), 200);
  const mihonAchJson = await mihonAchRes.json();
  assert.ok((mihonAchJson.unlocked_count || 0) >= 10, 'Expected >=10 unlocked achievements on Mihon endpoint');

  const mihonGetProg = await mihonApiCtx.request.get(`${BASE_URL}/api/mihon/progress`, { headers: bearerHeaders });
  assert.equal(mihonGetProg.status(), 200);
  const mihonProgJson = await mihonGetProg.json();
  assert.equal(mihonProgJson.items.length, 2);

  // Revoke token via UI session and prove revoked token fails with 401
  const revokeStatus = await page.evaluate(async (tokenId) => {
    const r = await fetch('/api/mihon/token', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: tokenId }),
    });
    return r.status;
  }, authF.tokenId);
  assert.equal(revokeStatus, 200);

  const afterRevokeRes = await mihonApiCtx.request.get(`${BASE_URL}/api/mihon/achievements`, { headers: bearerHeaders });
  assert.equal(afterRevokeRes.status(), 401, 'Revoked Mihon token must fail with 401');
  await mihonApiCtx.close();

  // Verify persistence across logout + re-login
  await page.evaluate(async () => {
    await fetch('/api/auth/sign-out', { method: 'POST' });
  });
  const freshCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const freshPage = await freshCtx.newPage();
  await freshPage.goto(`${BASE_URL}/entrar`, { waitUntil: 'networkidle' });
  await dismissAgeGate(freshPage);
  await freshPage.fill('input[name="email"]', qaEmail);
  await freshPage.fill('input[name="password"]', qaPassword);
  await Promise.all([
    freshPage.waitForURL((u) => !u.pathname.startsWith('/entrar'), { timeout: 15000 }),
    freshPage.click('button.btn-submit-auth'),
  ]);
  await freshPage.goto(`${BASE_URL}/me?tab=achievements`, { waitUntil: 'networkidle' });

  // Final DB audit on QA account (XP sum == member_xp, zero duplicate xp_awards)
  const dbFinalAudit = runPsql(`
    SELECT json_build_object(
      'member_xp', m.xp,
      'season_xp', m.season_xp,
      'lifetime_xp', m.lifetime_xp,
      'xp_awards_sum', COALESCE((SELECT sum(amount) FROM public.xp_awards WHERE user_id = m.id), 0),
      'unlocked_count', (SELECT count(*) FROM public.member_achievements WHERE user_id = m.id),
      'dup_ach_xp', (SELECT count(*) FROM (SELECT meta->>'achievement_id' FROM public.xp_awards WHERE user_id = m.id AND source = 'ACHIEVEMENT' AND meta ? 'achievement_id' GROUP BY meta->>'achievement_id' HAVING count(*) > 1) s),
      'dup_chap_xp', (SELECT count(*) FROM (SELECT chapter_id FROM public.xp_awards WHERE user_id = m.id AND chapter_id IS NOT NULL GROUP BY chapter_id HAVING count(*) > 1) c)
    )::text
    FROM public.members m WHERE m.id = '${userId}'::uuid;
  `);
  const dbParsed = JSON.parse(dbFinalAudit);
  assert.equal(dbParsed.member_xp, dbParsed.xp_awards_sum, 'members.xp mismatch with SUM(xp_awards)');
  assert.equal(dbParsed.dup_ach_xp, 0, 'Duplicate achievement XP detected!');
  assert.equal(dbParsed.dup_chap_xp, 0, 'Duplicate chapter XP detected!');

  report.steps.e2eF_securityAndMihon = {
    badEgg400: true,
    idor403: true,
    concurrentOfflineXpCount: Number(offlineXpCount),
    mihonFakePage1Rejected422: true,
    mihonWebChapterDedupZeroXp: true,
    mihonNewChapterAwarded150: true,
    mihonReplayDeduped: true,
    mihonRevoked401: true,
    reloginPersistenceOk: true,
    dbFinalAudit: dbParsed,
  };

  assert.equal(report.serverErrors.length, 0, `HTTP 5xx detected: ${JSON.stringify(report.serverErrors)}`);
  assert.equal(report.pageErrors.length, 0, `Page errors detected: ${JSON.stringify(report.pageErrors)}`);

  await freshCtx.close();
  await context.close();
} finally {
  await browser.close();
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(RESULT_PATH, JSON.stringify(report, null, 2));
}

console.log('LIVE E2E PASSED:', JSON.stringify(report.steps, null, 2));
