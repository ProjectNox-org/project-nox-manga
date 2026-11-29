import { expect, test } from '@playwright/test';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64'
);

const CH1_ID = '22222222-2222-4222-8222-222222222222';
const CH2_ID = '33333333-3333-4333-8333-333333333333';
const MISSING_ID = '44444444-4444-4444-8444-444444444444';

async function attachErrorCollectors(page: any) {
  const pageErrors: string[] = [];
  const unhandledRejections: string[] = [];
  page.on('pageerror', (err: Error) => pageErrors.push(err.stack || err.message));
  await page.addInitScript(() => {
    (window as any).__unhandledRejections = [];
    window.addEventListener('unhandledrejection', (event) => {
      (window as any).__unhandledRejections.push(String(event.reason?.stack || event.reason));
    });
  });
  return {
    assertClean: async () => {
      const rejections = await page.evaluate(() => (window as any).__unhandledRejections || []);
      unhandledRejections.push(...rejections);
      expect(pageErrors, 'Unexpected browser pageerrors').toEqual([]);
      expect(unhandledRejections, 'Unexpected unhandled promise rejections').toEqual([]);
    }
  };
}

async function mountRegressionHarness(page: any, scenario = 'multi') {
  await page.route('**/media/**', (route: any) =>
    route.fulfill({ contentType: 'image/png', body: PNG_1X1 })
  );
  await page.route('**/api/chapters/*/view', (route: any) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ counted: false }) })
  );
  await page.route('**/api/chapter-reactions**', (route: any) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ counts: {}, userReactions: [] }) })
  );
  await page.route('**/api/works/*/rating', (route: any) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: false }) })
  );
  await page.route('**/regression-harness**', (route: any) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#07040d"><div id="regression-root"></div><script type="module" src="/tests/fixtures/reader-null-regression-entry.ts"></script></body></html>`
    })
  );
  await page.goto(`/regression-harness?scenario=${scenario}`);
  await expect(page.locator('.work-hero-section')).toBeVisible();
}

async function assertNoBadReaderLinks(page: any) {
  const badLinks = await page.evaluate(() =>
    Array.from(document.querySelectorAll('a[href]'))
      .map((a) => a.getAttribute('href') || '')
      .filter((href) => /\/ler\/(?:null|undefined|nan)(?:$|[?#])/i.test(href) || href === '/null' || href === 'null')
  );
  expect(badLinks).toEqual([]);
}

test.describe('Reader /ler/null and Svelte lifecycle regression', () => {
  test('direct requests to /ler/null, /ler/undefined, and invalid IDs return 404 without 500 or sensitive leaks', async ({ request, page }) => {
    for (const badPath of ['/ler/null', '/ler/undefined', '/ler/invalid-id']) {
      const apiRes = await request.get(badPath, { maxRedirects: 3 });
      expect(apiRes.status(), `Expected 404 for ${badPath}`).toBe(404);
      const html = await apiRes.text();
      expect(html).not.toContain('invalid input syntax for type uuid');
      expect(html).not.toContain('lifecycle_outside_component');
      expect(html).not.toContain('password authentication');
    }

    // Valid UUID against unconfigured local DB returns controlled error page without leaking SQL details
    const missingRes = await request.get(`/ler/${MISSING_ID}`, { maxRedirects: 3 });
    expect([404, 500]).toContain(missingRes.status());
    const missingHtml = await missingRes.text();
    expect(missingHtml).not.toContain('invalid input syntax for type uuid');
    expect(missingHtml).not.toContain('password authentication');
    expect(missingHtml).not.toContain('lifecycle_outside_component');

    const pagesApiRes = await request.get('/api/chapters/null/pages');
    expect(pagesApiRes.status()).toBe(404);

    const viewApiRes = await request.post('/api/chapters/null/view', {
      headers: { origin: 'http://127.0.0.1:5173' }
    });
    expect(viewApiRes.status()).toBe(400);

    const collector = await attachErrorCollectors(page);
    const navRes = await page.goto('/ler/null');
    expect(navRes?.status()).toBe(404);
    await expect(page.locator('.error-page')).toBeVisible();
    await assertNoBadReaderLinks(page);
    await collector.assertClean();
  });

  for (const viewport of [
    { name: 'desktop', width: 1366, height: 900 },
    { name: 'mobile', width: 390, height: 844 }
  ]) {
    test(`valid reading, prev/next, history back, and return-to-work flow (${viewport.name})`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const collector = await attachErrorCollectors(page);
      await mountRegressionHarness(page, 'multi');
      await assertNoBadReaderLinks(page);

      // 1. Open first chapter from Work page
      await page.locator('.btn-read-primary').click();
      await expect(page.locator('.reader-glass-header')).toBeVisible();
      await expect(page.locator('.header-chapter-badge')).toContainText('Capítulo 1');
      await assertNoBadReaderLinks(page);

      // First chapter disables Previous and enables Next (desktop quick-btn + conclusion CTA)
      await expect(page.locator('.chapter-quick-btn.prev')).toHaveAttribute('aria-disabled', 'true');
      await expect(page.locator('.chapter-quick-btn.next')).toHaveAttribute('href', `/ler/${CH2_ID}`);
      await expect(page.locator('.btn-primary-next-hero')).toHaveAttribute('href', `/ler/${CH2_ID}`);

      // 2. Navigate to Next chapter (use conclusion hero CTA on mobile where compact quick-nav is hidden)
      if (viewport.name === 'desktop') {
        await page.locator('.chapter-quick-btn.next').click();
      } else {
        await page.locator('.btn-primary-next-hero').click();
      }
      await expect(page.locator('.header-chapter-badge')).toContainText('Capítulo 2');
      await expect(page.locator('.chapter-quick-btn.prev')).toHaveAttribute('href', `/ler/${CH1_ID}`);
      await expect(page.locator('.chapter-quick-btn.next')).toHaveAttribute('aria-disabled', 'true');
      await assertNoBadReaderLinks(page);

      // 3. Browser history back returns to Chapter 1, then back to Work page
      await page.goBack();
      await expect(page.locator('.header-chapter-badge')).toContainText('Capítulo 1');
      await page.goBack();
      await expect(page.locator('.work-hero-section')).toBeVisible();

      // 4. Re-enter reader and return via "Voltar" button
      await page.locator('.btn-read-primary').click();
      await expect(page.locator('.reader-glass-header')).toBeVisible();
      await page.locator('.btn-glass-back').click();
      await expect(page.locator('.work-hero-section')).toBeVisible();
      await assertNoBadReaderLinks(page);

      await collector.assertClean();
    });
  }

  test('single-chapter work, zero-chapter work, and invalid progress never generate /ler/null links', async ({ page }) => {
    const collector = await attachErrorCollectors(page);

    // Work with 0 published chapters
    await mountRegressionHarness(page, 'empty');
    await expect(page.locator('.btn-read-primary')).toHaveCount(0);
    await expect(page.locator('.chapter-empty-state')).toBeVisible();
    await assertNoBadReaderLinks(page);

    // Work with invalid/null progress falls back cleanly to valid chapter
    await mountRegressionHarness(page, 'null-progress');
    await expect(page.locator('.btn-read-primary')).toHaveAttribute('href', `/ler/${CH1_ID}`);
    await assertNoBadReaderLinks(page);

    // Single-chapter work opens reader with both prev and next disabled
    await mountRegressionHarness(page, 'single');
    await expect(page.locator('.btn-read-primary')).toHaveAttribute('href', `/ler/${CH1_ID}`);
    await page.locator('.btn-read-primary').click();
    await expect(page.locator('.reader-glass-header')).toBeVisible();
    await expect(page.locator('.chapter-quick-btn.prev')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.locator('.chapter-quick-btn.next')).toHaveAttribute('aria-disabled', 'true');
    await assertNoBadReaderLinks(page);

    await collector.assertClean();
  });
});
