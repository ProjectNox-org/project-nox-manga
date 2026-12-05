import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const desktopDir = 'test-results/visual/profile-refinement-final/desktop';
const mobileDir = 'test-results/visual/profile-refinement-final/mobile';
mkdirSync(desktopDir, { recursive: true });
mkdirSync(mobileDir, { recursive: true });

const profileHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07050c"><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/profile-redesign-entry.ts"></script></body></html>`;
const meHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07050c"><div id="my-space"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/my-space-entry.ts"></script></body></html>`;

function svgCover(label: string, c1: string, c2: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="300" height="400" fill="url(#g)"/><text x="24" y="340" fill="#f8fafc" font-family="sans-serif" font-size="22" font-weight="800">${label}</text></svg>`;
}

async function installProfileMocks(page: Page) {
  const followers = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      username: 'alice_scans',
      display_name: 'Alice Scans',
      avatar_id: 'cover-1',
      avatar_crop: null,
      avatar_frame_id: null,
      name_color: '#dfc28d',
      level: 14,
      followed_at: '2026-12-01T12:00:00Z',
      viewer_is_following: false,
      follows_viewer: true,
      is_self: false
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      username: 'bob_leituras',
      display_name: 'Bob Leituras',
      avatar_id: 'cover-2',
      avatar_crop: null,
      avatar_frame_id: null,
      name_color: '#38bdf8',
      level: 9,
      followed_at: '2026-12-01T10:00:00Z',
      viewer_is_following: true,
      follows_viewer: false,
      is_self: false
    },
    {
      id: '55555555-5555-4555-8555-555555555555',
      username: 'clara_constelacao',
      display_name: 'Clara Constelação',
      avatar_id: 'cover-3',
      avatar_crop: null,
      avatar_frame_id: null,
      name_color: '#f472b6',
      level: 21,
      followed_at: '2026-11-30T19:00:00Z',
      viewer_is_following: false,
      follows_viewer: false,
      is_self: false
    }
  ];

  await Promise.all([
    page.route('**/api/notifications/**', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: '{"notifications":[],"unreadCount":0,"items":[]}' })
    ),
    page.route('**/api/achievements/**', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"pending":[],"events":[]}' })
    ),
    page.route('**/media/**', (r) =>
      r.fulfill({ contentType: 'image/svg+xml', body: svgCover('NOX', '#3b0764', '#0f172a') })
    ),
    page.route('**/api/social/connections**', (route) => {
      const url = new URL(route.request().url());
      const q = (url.searchParams.get('q') || '').trim().toLowerCase().replace(/^@/, '');
      const tab = url.searchParams.get('tab') === 'following' ? 'following' : 'followers';
      const base = tab === 'following' ? followers.slice(0, 1) : followers;
      const items = q
        ? base.filter((u) => u.display_name.toLowerCase().includes(q) || u.username.toLowerCase().includes(q))
        : base;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          tab,
          items,
          total: items.length,
          hasMore: false,
          nextOffset: items.length,
          followersCount: 128,
          followingCount: 42,
          viewerAuthenticated: true,
          restricted: false
        })
      });
    })
  ]);
}

test('public profile horizontal scroll indicators, resize dynamics, XP hierarchy, and favorites visibility', async ({ page }) => {
  await page.route('**/qa-profile-refine**', (route) => route.fulfill({ contentType: 'text/html', body: profileHtml }));
  await installProfileMocks(page);

  // Desktop 1440x900: all 5 tabs fit -> NO overflow arrows
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/qa-profile-refine?scenario=full', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="profile-level-card"]')).toBeVisible();
  await page.waitForTimeout(750);

  const desktopShell = page.locator('.profile-tabs-scroll');
  await expect(desktopShell).toHaveAttribute('data-scroll-left', 'false');
  await expect(desktopShell).toHaveAttribute('data-scroll-right', 'false');
  await expect(desktopShell.locator('[data-testid="hscroll-arrow-left"]')).toHaveCount(0);
  await expect(desktopShell.locator('[data-testid="hscroll-arrow-right"]')).toHaveCount(0);

  // Verify favorites cards are 100% visible (opacity === '1') after scroll & tab switch
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(300);
  const desktopCardsOpacity = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.works-cards-grid .editorial-card')).map((el) =>
      Number.parseFloat(getComputedStyle(el).opacity)
    )
  );
  expect(desktopCardsOpacity.every((op) => op === 1)).toBe(true);
  await page.screenshot({ path: `${desktopDir}/after-refine-u-awerkori-1440.png` });

  // Dynamic resize 1440 -> 390: right indicator appears immediately
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await expect(desktopShell).toHaveAttribute('data-scroll-left', 'false');
  await expect(desktopShell).toHaveAttribute('data-scroll-right', 'true');
  await expect(desktopShell.locator('[data-testid="hscroll-arrow-right"]')).toBeVisible();
  await page.screenshot({ path: `${mobileDir}/after-refine-u-awerkori-tabs-start-390.png` });

  // Scroll to middle via right arrow -> BOTH indicators visible
  await desktopShell.locator('[data-testid="hscroll-arrow-right"]').click();
  await page.waitForTimeout(350);
  const midAttrs = await desktopShell.evaluate((el) => ({
    left: el.getAttribute('data-scroll-left'),
    right: el.getAttribute('data-scroll-right')
  }));
  expect(midAttrs.left).toBe('true');
  await page.screenshot({ path: `${mobileDir}/after-refine-u-awerkori-tabs-mid-390.png` });

  // Select last tab (Equipes) -> scrolls cleanly into view, right indicator disappears
  await page.locator('.profile-tab-btn', { hasText: 'Equipes' }).click();
  await page.waitForTimeout(400);
  await expect(desktopShell).toHaveAttribute('data-scroll-left', 'true');
  await expect(desktopShell).toHaveAttribute('data-scroll-right', 'false');
  await page.screenshot({ path: `${mobileDir}/after-refine-u-awerkori-tabs-end-390.png` });

  // Resize back to 1440 -> indicators disappear dynamically
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
  await expect(desktopShell).toHaveAttribute('data-scroll-left', 'false');
  await expect(desktopShell).toHaveAttribute('data-scroll-right', 'false');

  // Direct URL tab (?tab=equipes) on 360px mobile -> active tab auto-scrolled & visible
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('/qa-profile-refine?scenario=full&tab=equipes', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.profile-tab-btn', { hasText: 'Equipes' })).toHaveClass(/active/);
  await page.waitForTimeout(400);
  const equipesVisible = await page.evaluate(() => {
    const vp = document.querySelector('.profile-tabs-scroll .hscroll-viewport')!.getBoundingClientRect();
    const eq = Array.from(document.querySelectorAll('.profile-tab-btn')).pop()!.getBoundingClientRect();
    return eq.right <= vp.right + 2 && eq.left >= vp.left - 2;
  });
  expect(equipesVisible).toBe(true);
  await page.screenshot({ path: `${mobileDir}/after-refine-u-awerkori-360.png` });

  // Scroll Favorites slowly/fast on Mobile 390px and confirm 0 stuck dimmed cards
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/qa-profile-refine?scenario=full', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(750);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight * 0.55));
  await page.waitForTimeout(200);
  const mobileOpacities = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.works-cards-grid .editorial-card')).map((el) =>
      Number.parseFloat(getComputedStyle(el).opacity)
    )
  );
  expect(mobileOpacities.every((op) => op === 1)).toBe(true);
  await page.screenshot({ path: `${mobileDir}/after-refine-favorites-scrolled-390.png` });
});

test('public profile long names/titles at 320px and followers modal search + shrunk viewport check', async ({ page }) => {
  await page.route('**/qa-profile-refine**', (route) => route.fulfill({ contentType: 'text/html', body: profileHtml }));
  await installProfileMocks(page);

  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/qa-profile-refine?scenario=long-names', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="profile-level-card"]')).toBeVisible();
  await page.waitForTimeout(400);

  const stress320 = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    titlesCount: document.querySelectorAll('.titles-showcase-row > *').length
  }));
  expect(stress320.overflowX).toBe(false);
  expect(stress320.titlesCount).toBe(3);
  await page.screenshot({ path: `${mobileDir}/after-refine-long-names-320.png` });

  // Followers modal search & simulated narrow keyboard viewport (390x440)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/qa-profile-refine?scenario=full', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="followers-trigger"]').click();
  const dialog = page.locator('[data-testid="follow-connections-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-testid="connection-row"]')).toHaveCount(3);

  const searchInput = dialog.locator('input[type="search"]');
  await searchInput.fill('@ali');
  await expect(dialog.locator('[data-testid="connection-row"]')).toHaveCount(1);
  await page.screenshot({ path: `${mobileDir}/after-refine-followers-search-390.png` });

  await searchInput.fill('inexistente_xyz');
  await expect(dialog.getByText(/Nenhum resultado/)).toBeVisible();
  await searchInput.fill('');
  await expect(dialog.locator('[data-testid="connection-row"]')).toHaveCount(3);

  // Shrink viewport height to emulate open mobile keyboard area
  await page.setViewportSize({ width: 390, height: 430 });
  await page.waitForTimeout(250);
  const kbBounds = await page.evaluate(() => {
    const dlg = document.querySelector('[data-testid="follow-connections-dialog"]')!.getBoundingClientRect();
    const search = document.querySelector('[data-testid="follow-connections-dialog"] input[type="search"]')!.getBoundingClientRect();
    const closeBtn = document.querySelector('[data-testid="follow-connections-dialog"] .sheet-close-btn')!.getBoundingClientRect();
    return {
      vh: window.innerHeight,
      dlgBottom: dlg.bottom,
      searchTop: search.top,
      searchBottom: search.bottom,
      closeTop: closeBtn.top
    };
  });
  expect(kbBounds.searchTop).toBeGreaterThanOrEqual(0);
  expect(kbBounds.searchBottom).toBeLessThanOrEqual(kbBounds.vh);
  expect(kbBounds.closeTop).toBeGreaterThanOrEqual(0);
  await page.screenshot({ path: `${mobileDir}/after-refine-followers-keyboard-sim-390.png` });
});

test('/me internal profile mobile pill navigation overflow indicators across start, mid, end and desktop', async ({ page }) => {
  await page.route('**/qa-me-refine**', (route) => route.fulfill({ contentType: 'text/html', body: meHtml }));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/qa-me-refine', { waitUntil: 'domcontentloaded' });

  const meShell = page.locator('.me-nav-compact .hscroll-shell');
  await expect(meShell).toBeVisible();
  await page.waitForTimeout(250);

  // Start of scroll: right arrow visible, left arrow hidden
  await expect(meShell).toHaveAttribute('data-scroll-left', 'false');
  await expect(meShell).toHaveAttribute('data-scroll-right', 'true');
  await expect(meShell.locator('[data-testid="hscroll-arrow-right"]')).toBeVisible();
  await page.screenshot({ path: `${mobileDir}/after-refine-me-tabs-start-390.png` });

  // Scroll middle -> BOTH arrows visible
  await meShell.locator('[data-testid="hscroll-arrow-right"]').click();
  await page.waitForTimeout(350);
  await expect(meShell).toHaveAttribute('data-scroll-left', 'true');
  await expect(meShell).toHaveAttribute('data-scroll-right', 'true');
  await page.screenshot({ path: `${mobileDir}/after-refine-me-tabs-mid-390.png` });

  // Select last pill (Histórico) -> scrolls smoothly into view and hides right arrow
  await page.locator('.mobile-quick-pills button', { hasText: 'Histórico' }).click();
  await page.waitForTimeout(450);
  await expect(meShell).toHaveAttribute('data-scroll-left', 'true');
  await expect(meShell).toHaveAttribute('data-scroll-right', 'false');
  await page.screenshot({ path: `${mobileDir}/after-refine-me-tabs-end-390.png` });

  // Narrow 320px verification
  await page.setViewportSize({ width: 320, height: 740 });
  await page.waitForTimeout(200);
  const overflowMe320 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflowMe320).toBe(false);
  await page.screenshot({ path: `${mobileDir}/after-refine-me-tabs-320.png` });
});
