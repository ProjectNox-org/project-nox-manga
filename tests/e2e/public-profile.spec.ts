import { test, expect } from '@playwright/test';
import { testArtifactDir } from '../test-artifacts';

const screenshotDir = testArtifactDir('public-profile');

test.describe('Public Profile: Conquistas & Cosméticos', () => {
  test.beforeEach(async ({ context }, testInfo) => {
    const origin = new URL(testInfo.project.use.baseURL as string).origin;
    await context.addCookies([
      {
        name: 'nox-age-status',
        value: 'ADULT',
        url: origin
      },
      {
        name: 'nox-blur-nsfw',
        value: 'false',
        url: origin
      }
    ]);
  });

  async function ensureAgeGateDismissed(page: any) {
    const ageModal = page.locator('.age-gate-backdrop');
    if (await ageModal.isVisible().catch(() => false)) {
      const confirmButton = page.getByRole('button', { name: 'Confirmar e Continuar' });
      if (await confirmButton.isVisible().catch(() => false)) {
        await confirmButton.click();
        await expect(ageModal).toBeHidden();
      }
    }
  }

  // #203 (414a05f) replaced the stats grid with section tabs; contract: tabs switch in place, never redirect to /me.
  const tab = (page: any, name: string) =>
    page.getByRole('navigation', { name: 'Seções do perfil' }).locator('.profile-tab-btn').filter({ hasText: name });

  test('section tabs show achievements as X/Y and cosmetics count', async ({ page }) => {
    await page.goto('/u/kiritsuguxs', { waitUntil: 'networkidle' });
    await ensureAgeGateDismissed(page);
    await expect(page.locator('.display-name')).toBeVisible();
    await expect(tab(page, 'Favoritos')).toBeVisible();
    await expect(tab(page, 'Conquistas').locator('.tab-count-pill')).toHaveText(/^\s*\d+\/\d+\s*$/);
    await expect(tab(page, 'Cosméticos').locator('.tab-count-pill')).toHaveText(/^\s*\d+\s*$/);
  });

  for (const [name, pane] of [
    ['Conquistas', '.achievements-pane'],
    ['Cosméticos', '.cosmetics-pane']
  ])
    test(`clicking ${name} tab activates it without redirecting to /me`, async ({ page }) => {
      await page.goto('/u/kiritsuguxs', { waitUntil: 'networkidle' });
      await ensureAgeGateDismissed(page);
      await tab(page, name).click();
      expect(new URL(page.url()).pathname).toBe('/u/kiritsuguxs');
      await expect(tab(page, name)).toHaveClass(/active/);
      await expect(page.locator(pane)).toBeVisible();
    });

  test('mobile viewport has no horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/u/kiritsuguxs', { waitUntil: 'networkidle' });
    await ensureAgeGateDismissed(page);
    await expect(tab(page, 'Conquistas')).toBeVisible();
    const profilePage = page.locator('.profile-page');
    const [scrollW, clientW] = await profilePage.evaluate((el: Element) => [el.scrollWidth, el.clientWidth]);
    expect(scrollW).toBeLessThanOrEqual(clientW + 1);
  });

  test('direct tab navigation via query parameter (?tab=cosmeticos)', async ({ page }) => {
    await page.goto('/u/kiritsuguxs?tab=cosmeticos', { waitUntil: 'networkidle' });
    await ensureAgeGateDismissed(page);
    await expect(tab(page, 'Cosméticos')).toHaveClass(/active/);
    await expect(page.locator('.cosmetics-pane')).toBeVisible();
  });

  test('captures desktop and mobile screenshots for visual verification', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/u/kiritsuguxs', { waitUntil: 'networkidle' });
    await ensureAgeGateDismissed(page);
    await page.screenshot({ path: `${screenshotDir}/public_profile_desktop.png`, fullPage: true });
    await tab(page, 'Cosméticos').click();
    await expect(page.locator('.cosmetics-pane')).toBeVisible();
    await page.screenshot({ path: `${screenshotDir}/public_profile_desktop_cosmetics.png`, fullPage: true });
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto('/u/kiritsuguxs', { waitUntil: 'networkidle' });
    await ensureAgeGateDismissed(page);
    await page.screenshot({ path: `${screenshotDir}/public_profile_mobile.png`, fullPage: true });
  });
});
