import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const desktopDir = '/home/awerkori/Downloads/Desktop';
const mobileDir = '/home/awerkori/Downloads/Mobile';
mkdirSync(desktopDir, { recursive: true });
mkdirSync(mobileDir, { recursive: true });

const harnessHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07050c"><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/mission-refinement-entry.ts"></script></body></html>`;

const viewports = [
  { name: 'Desktop', width: 1440, height: 900, outDir: desktopDir },
  { name: 'Mobile', width: 390, height: 844, outDir: mobileDir }
] as const;

for (const vp of viewports) {
  test(`visual verification on ${vp.name} (${vp.width}x${vp.height})`, async ({ page }) => {
    await page.route('**/qa-mission**', (route) =>
      route.fulfill({ contentType: 'text/html', body: harnessHtml })
    );
    await page.setViewportSize({ width: vp.width, height: vp.height });

    // 1. Cosmetics inventory (All categories)
    await page.goto('/qa-mission?mode=cosmetics', { waitUntil: 'networkidle' });
    await expect(page.locator('.inventory-toolbar button')).toHaveCount(5);
    await expect(page.locator('.cosmetic-card')).toHaveCount(7);
    const hasOverflowCosm = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasOverflowCosm).toBe(false);
    await page.screenshot({ path: `${vp.outDir}/01-cosmeticos-inventario-todos.png`, fullPage: true });

    // 2. Cosmetics -> Títulos (3 categories: Loja / Ranking, Site, Scans)
    await page.getByRole('button', { name: /Títulos/i }).click();
    await expect(page.locator('.title-group-section')).toHaveCount(3);
    await page.screenshot({ path: `${vp.outDir}/02-cosmeticos-titulos-categorias.png`, fullPage: true });

    // 3. Profile headers with 1, 2, 3 active simultaneous titles + long-title wrap stress
    await page.goto('/qa-mission?mode=titles', { waitUntil: 'networkidle' });
    await expect(page.locator('[data-testid="profile-title-case"]')).toHaveCount(4);
    const hasOverflowTitles = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasOverflowTitles).toBe(false);
    await page.screenshot({ path: `${vp.outDir}/03-perfil-titulos-estados.png`, fullPage: true });

    if (vp.name === 'Mobile') {
      await page.setViewportSize({ width: 320, height: 740 });
      const hasOverflow320 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(hasOverflow320).toBe(false);
      await page.setViewportSize({ width: vp.width, height: vp.height });
    }

    // 4. Staff panel (Líder, Moderador, Staff do Site + Audit log)
    await page.goto('/qa-mission?mode=staff', { waitUntil: 'networkidle' });
    await expect(page.locator('.qa-staff-card')).toHaveCount(3);
    await expect(page.locator('.qa-audit-row')).toHaveCount(2);
    const hasOverflowStaff = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasOverflowStaff).toBe(false);
    await page.screenshot({ path: `${vp.outDir}/04-painel-staff-hierarquia.png`, fullPage: true });

    // 5. Gold achievement toast (single popup with XP integrated, zero duplicate purple popup)
    await page.goto('/qa-mission?mode=toasts', { waitUntil: 'networkidle' });
    await page.evaluate(() => (window as any).__noxTriggerGoldToast());
    const goldToast = page.getByTestId('achievement-unlock-toast');
    await expect(goldToast).toBeVisible();
    await page.waitForTimeout(350);
    const goldOpacity = await goldToast.evaluate((el) => parseFloat(getComputedStyle(el).opacity || '0'));
    expect(goldOpacity).toBeGreaterThanOrEqual(0.95);
    await expect(page.getByTestId('xp-progression-toast')).toHaveCount(0);
    const goldRect = await goldToast.boundingBox();
    expect(goldRect).not.toBeNull();
    expect(goldRect!.y).toBeGreaterThanOrEqual(58); // Clear below sticky topbar
    if (vp.name === 'Mobile') {
      const h1Rect = await page.locator('.qa-h1').first().boundingBox();
      if (h1Rect) {
        expect(goldRect!.y).toBeGreaterThanOrEqual(h1Rect.y + h1Rect.height + 8);
      }
      expect(goldRect!.y + goldRect!.height).toBeLessThan(vp.height - 70); // Clear above mobile bottom nav
    }
    await page.screenshot({ path: `${vp.outDir}/05-popup-conquista-dourado.png`, fullPage: false });

    // 6. Purple common XP toast
    await page.evaluate(() => (window as any).__noxTriggerPurpleToast());
    const purpleToastCard = page.locator('.xp-toast-card');
    await expect(purpleToastCard).toBeVisible();
    await page.waitForTimeout(350);
    const purpleOpacity = await purpleToastCard.evaluate((el) => parseFloat(getComputedStyle(el).opacity || '0'));
    expect(purpleOpacity).toBeGreaterThanOrEqual(0.95);
    await expect(page.getByTestId('achievement-unlock-toast')).toHaveCount(0);
    const purpleRect = await purpleToastCard.boundingBox();
    expect(purpleRect).not.toBeNull();
    expect(purpleRect!.y).toBeGreaterThanOrEqual(58);
    if (vp.name === 'Mobile') {
      const h1Rect = await page.locator('.qa-h1').first().boundingBox();
      if (h1Rect) {
        expect(purpleRect!.y).toBeGreaterThanOrEqual(h1Rect.y + h1Rect.height + 8);
      }
      expect(purpleRect!.y + purpleRect!.height).toBeLessThan(vp.height - 70);
    }
    await page.screenshot({ path: `${vp.outDir}/06-popup-xp-roxo.png`, fullPage: false });
  });
}
