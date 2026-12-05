import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const desktopDir = 'test-results/visual/profile-redesign/desktop';
const mobileDir = 'test-results/visual/profile-redesign/mobile';
mkdirSync(desktopDir, { recursive: true });
mkdirSync(mobileDir, { recursive: true });

const harnessHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07050c"><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/profile-redesign-entry.ts"></script></body></html>`;

function coverSvg(title: string, c1: string, c2: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="300" height="400" fill="url(#g)"/><circle cx="220" cy="95" r="70" fill="rgba(223,194,141,0.22)"/><path d="M0 280 Q150 220 300 290 L300 400 L0 400 Z" fill="rgba(7,5,12,0.72)"/><text x="24" y="340" fill="#f8fafc" font-family="sans-serif" font-size="22" font-weight="800">${title}</text><text x="24" y="368" fill="#dfc28d" font-family="sans-serif" font-size="13" font-weight="700">PROJECT NOX</text></svg>`;
}

const bannerSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 400"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#19102d"/><stop offset="50%" stop-color="#2e1859"/><stop offset="100%" stop-color="#0b0f1f"/></linearGradient></defs><rect width="1280" height="400" fill="url(#bg)"/><circle cx="960" cy="140" r="180" fill="rgba(167,139,250,0.24)"/><circle cx="320" cy="260" r="140" fill="rgba(223,194,141,0.16)"/></svg>`;

const avatarSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><defs><linearGradient id="av" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#6d28d9"/><stop offset="100%" stop-color="#dfc28d"/></linearGradient></defs><rect width="256" height="256" fill="#141127"/><circle cx="128" cy="128" r="110" fill="url(#av)" opacity="0.9"/><text x="128" y="148" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="92" font-weight="900">A</text></svg>`;

function installMediaAndSocialRoutes(page: import('@playwright/test').Page, initialFollowersCount = 128) {
  let ownerFollowingByViewer = false;
  let ownerFollowersCount = initialFollowersCount;

  const followers = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      username: 'alice_scans',
      display_name: 'Alice Scans',
      avatar_id: 'cover-1',
      avatar_crop: null,
      avatar_frame_id: 'moldura-ouro',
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

  const following = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      username: 'alice_scans',
      display_name: 'Alice Scans',
      avatar_id: 'cover-1',
      avatar_crop: null,
      avatar_frame_id: 'moldura-ouro',
      name_color: '#dfc28d',
      level: 14,
      followed_at: '2026-12-01T12:00:00Z',
      viewer_is_following: false,
      follows_viewer: true,
      is_self: false
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      username: 'leitor_nox',
      display_name: 'Leitor Nox',
      avatar_id: 'cover-4',
      avatar_crop: null,
      avatar_frame_id: null,
      name_color: null,
      level: 6,
      followed_at: '2026-11-29T08:00:00Z',
      viewer_is_following: false,
      follows_viewer: false,
      is_self: true
    }
  ];

  return Promise.all([
    page.route('**/api/notifications/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ notifications: [], unreadCount: 0, items: [] })
      })
    ),
    page.route('**/api/achievements/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, pending: [], events: [] })
      })
    ),
    page.route('**/media/**', (route) => {
      const url = route.request().url();
      let svg = coverSvg('SHADOW', '#3b0764', '#0f172a');
      if (url.includes('banner-hero')) svg = bannerSvg;
      else if (url.includes('avatar-hero')) svg = avatarSvg;
      else if (url.includes('cover-2')) svg = coverSvg('ASTRAL', '#1e3a8a', '#090d1e');
      else if (url.includes('cover-3')) svg = coverSvg('NOCTURNE', '#4c1d95', '#170922');
      else if (url.includes('cover-4')) svg = coverSvg('OBSIDIAN', '#7c2d12', '#120806');
      else if (url.includes('cover-5')) svg = coverSvg('CRIMSON', '#881337', '#130710');
      else if (url.includes('cover-6')) svg = coverSvg('VELVET', '#134e4a', '#071316');
      return route.fulfill({ contentType: 'image/svg+xml', body: svg });
    }),
    page.route('**/api/social/connections**', (route) => {
      const reqUrl = new URL(route.request().url());
      const tab = reqUrl.searchParams.get('tab') === 'following' ? 'following' : 'followers';
      const q = (reqUrl.searchParams.get('q') || '').trim().toLowerCase().replace(/^@/, '');
      const scenario = new URL(page.url()).searchParams.get('scenario') || 'full';

      if (scenario === 'empty-private') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            tab,
            items: [],
            total: 0,
            hasMore: false,
            nextOffset: 0,
            followersCount: 0,
            followingCount: 0,
            viewerAuthenticated: true,
            restricted: false
          })
        });
      }

      const pool = tab === 'following' ? following : followers;
      const filtered = q
        ? pool.filter(
            (i) =>
              i.display_name.toLowerCase().includes(q) ||
              i.username.toLowerCase().includes(q)
          )
        : pool;

      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          tab,
          items: filtered,
          total: filtered.length,
          hasMore: false,
          nextOffset: filtered.length,
          followersCount: ownerFollowersCount,
          followingCount: 42,
          viewerAuthenticated: scenario !== 'anonymous',
          restricted: false
        })
      });
    }),
    page.route('**/api/social/follow', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      const targetUserId = String(body.targetUserId || '');
      const explicitAction = body.action === 'follow' || body.action === 'unfollow' ? body.action : null;

      if (targetUserId === '11111111-1111-4111-8111-111111111111') {
        const next = explicitAction ? explicitAction === 'follow' : !ownerFollowingByViewer;
        if (next !== ownerFollowingByViewer) {
          ownerFollowingByViewer = next;
          ownerFollowersCount += next ? 1 : -1;
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            following: ownerFollowingByViewer,
            followersCount: ownerFollowersCount
          })
        });
      }

      const match = [...followers, ...following].find((u) => u.id === targetUserId);
      const next = explicitAction ? explicitAction === 'follow' : !(match?.viewer_is_following ?? false);
      for (const u of [...followers, ...following]) {
        if (u.id === targetUserId) u.viewer_is_following = next;
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ following: next, followersCount: 50 })
      });
    })
  ]);
}

async function gotoHarness(page: import('@playwright/test').Page, path: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="profile-level-card"]')).toBeVisible({ timeout: 15000 });
  await page.evaluate(async () => {
    await document.fonts.ready;
    const imgs = Array.from(document.querySelectorAll('img'));
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((res) => {
              img.addEventListener('load', () => res(), { once: true });
              img.addEventListener('error', () => res(), { once: true });
              setTimeout(res, 1000);
            })
      )
    );
  });
}

test('redesigned profile visual & interactive verification on Desktop (1440px, 1920px, 768px)', async ({ page }) => {
  await page.route('**/qa-profile-redesign**', (route) =>
    route.fulfill({ contentType: 'text/html', body: harnessHtml })
  );
  await installMediaAndSocialRoutes(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoHarness(page, '/qa-profile-redesign?scenario=full');

  // 1. Default tab MUST be Favoritos, redesigned level card & 3 titles present
  const favTab = page.locator('.profile-tab-btn', { hasText: 'Favoritos' });
  await expect(favTab).toHaveClass(/active/);
  await expect(page.locator('[data-testid="profile-level-card"]')).toBeVisible();
  await expect(page.locator('.titles-showcase-row > *')).toHaveCount(3);
  await expect(page.locator('.profile-banner-wrap')).toHaveCSS('overflow', 'hidden');

  const layoutCheck = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    tabsClipped: Array.from(document.querySelectorAll('.profile-tab-btn')).some((el) => {
      const nav = document.querySelector('.profile-tabs-header')!.getBoundingClientRect();
      return el.getBoundingClientRect().right > nav.right + 2;
    })
  }));
  expect(layoutCheck.overflowX).toBe(false);
  expect(layoutCheck.tabsClipped).toBe(false);

  await page.screenshot({ path: `${desktopDir}/after-redesign-u-awerkori-1440.png` });
  await page.screenshot({ path: `${desktopDir}/after-redesign-u-awerkori-1440-full.png`, fullPage: true });

  // 2. Open Seguidores modal + follow-back action + switch to Seguindo
  await page.locator('[data-testid="followers-trigger"]').click();
  const dialog = page.locator('[data-testid="follow-connections-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(page.locator('[data-testid="connection-row"]')).toHaveCount(3);
  await expect(dialog.getByRole('button', { name: 'Seguir de volta' }).first()).toBeVisible();
  await page.waitForTimeout(320);
  await page.screenshot({ path: `${desktopDir}/after-redesign-followers-modal-1440.png` });

  // Click Seguir de volta on Alice
  await dialog.getByRole('button', { name: 'Seguir de volta' }).first().click();
  await expect(dialog.locator('[data-testid="connection-row"]').first().getByRole('button', { name: 'Seguindo' })).toBeVisible();

  // Switch to Seguindo tab inside sheet
  await dialog.getByRole('tab', { name: /Seguindo/i }).click();
  await expect(dialog.locator('[data-testid="connection-row"]')).toHaveCount(2);
  await expect(dialog.getByText('Você', { exact: true })).toBeVisible();
  await page.waitForTimeout(220);
  await page.screenshot({ path: `${desktopDir}/after-redesign-following-modal-1440.png` });
  await dialog.getByRole('button', { name: 'Fechar' }).click();

  // 3. Visit another profile & click Follow CTA
  await gotoHarness(page, '/qa-profile-redesign?scenario=visitor');
  const followBtn = page.locator('.btn-profile-action.follow');
  await expect(followBtn).toHaveText(/Seguir/);
  await followBtn.click();
  await expect(followBtn).toHaveText(/Seguindo/);

  // 4. Desktop 1920x1080 & Tablet 768x900
  await gotoHarness(page, '/qa-profile-redesign?scenario=full');
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.screenshot({ path: `${desktopDir}/after-redesign-u-awerkori-1920.png` });

  await page.setViewportSize({ width: 768, height: 900 });
  const tabletCheck = await page.evaluate(() => {
    const nav = document.querySelector('.profile-tabs-header')!.getBoundingClientRect();
    const tabs = Array.from(document.querySelectorAll('.profile-tab-btn')).map((el) => ({
      text: el.textContent?.trim(),
      right: Math.round(el.getBoundingClientRect().right),
      width: Math.round(el.getBoundingClientRect().width)
    }));
    return {
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      navRight: Math.round(nav.right),
      navWidth: Math.round(nav.width),
      tabs,
      tabsClipped: tabs.some((t) => t.right > Math.round(nav.right) + 2)
    };
  });
  expect(tabletCheck.overflowX).toBe(false);
  expect(tabletCheck.tabsClipped, JSON.stringify(tabletCheck)).toBe(false);
  await page.screenshot({ path: `${desktopDir}/after-redesign-u-awerkori-768.png` });
});

test('redesigned profile visual & interactive verification on Mobile (390px, 320px) + tabs & edge cases', async ({ page }) => {
  await page.route('**/qa-profile-redesign**', (route) =>
    route.fulfill({ contentType: 'text/html', body: harnessHtml })
  );
  await installMediaAndSocialRoutes(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await gotoHarness(page, '/qa-profile-redesign?scenario=full');

  // Favorites default + 2-column vertical cards visible early above fold without overflow
  const mobileChecks = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.works-cards-grid .editorial-card')).map((el) =>
      el.getBoundingClientRect()
    );
    const sameRowCount = cards.filter((c) => Math.abs(c.top - (cards[0]?.top ?? 0)) < 8).length;
    const tabsRect = document.querySelector('.profile-tabs-header')?.getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      mm860: window.matchMedia('(max-width: 860px)').matches,
      labelFullDisplay: getComputedStyle(document.querySelector('.tab-label-full')!).display,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      sameRowCount,
      tabsTop: tabsRect?.top ?? 9999
    };
  });
  expect(mobileChecks.overflowX).toBe(false);
  expect(mobileChecks.sameRowCount).toBe(2);
  expect(mobileChecks.tabsTop).toBeLessThan(780);

  await page.screenshot({ path: `${mobileDir}/after-redesign-u-awerkori-390.png` });
  await page.screenshot({ path: `${mobileDir}/after-redesign-u-awerkori-390-full.png`, fullPage: true });

  // Scroll to bottom and verify mobile-bottom does not obscure last favorite row
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${mobileDir}/after-redesign-u-awerkori-390-bottom.png` });

  // Open mobile Followers bottom sheet
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator('[data-testid="followers-trigger"]').click();
  const dialog = page.locator('[data-testid="follow-connections-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-testid="connection-row"]').first()).toBeVisible();
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${mobileDir}/after-redesign-followers-sheet-390.png` });
  await dialog.getByRole('button', { name: 'Fechar' }).click();

  // Switch tabs (Conquistas & Cosméticos)
  await page.locator('.profile-tab-btn', { hasText: 'Conquistas' }).click();
  await expect(page.locator('.achievement-card')).toHaveCount(2);
  await page.screenshot({ path: `${mobileDir}/after-redesign-conquistas-390.png` });

  await page.locator('.profile-tab-btn', { hasText: /Cosméticos/i }).click();
  await expect(page.locator('.cosmetic-card')).toHaveCount(4);

  // Stress test: long names & titles at 320px
  await page.setViewportSize({ width: 320, height: 740 });
  await gotoHarness(page, '/qa-profile-redesign?scenario=long-names');
  const overflow320 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow320).toBe(false);
  await page.screenshot({ path: `${mobileDir}/after-redesign-long-names-320.png` });

  // Edge case: empty/private state at 390px
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoHarness(page, '/qa-profile-redesign?scenario=empty-private');
  await expect(page.getByText('Favoritos Privados')).toBeVisible();
  await page.screenshot({ path: `${mobileDir}/after-redesign-empty-private-390.png` });
});
