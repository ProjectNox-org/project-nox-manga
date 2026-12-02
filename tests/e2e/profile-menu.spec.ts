import { expect, test } from '@playwright/test';
import { ownerCookies } from '../../scripts/owner-session.mjs';

const screenshots = 'test-results/screenshots';
const navItems = [
  ['Editar Perfil', 'Editar Perfil'],
  ['Privacidade', 'Privacidade'],
  ['Configurações', 'Configurações'],
  ['Biblioteca', 'Minha Biblioteca'],
  ['Favoritos', 'Obras Favoritas'],
  ['Histórico', 'Histórico de Leitura'],
  ['Conquistas', 'Conquistas & Distintivos Cósmicos'],
  ['Cosméticos', 'Meus Cosméticos'],
  ['Downloads', 'Capítulos Salvos Offline'],
  ['Notificações', 'Notificações']
] as const;

test.describe('Profile menu', () => {
  test.beforeEach(async ({ context }, testInfo) => {
    const origin = new URL(testInfo.project.use.baseURL as string).origin;
    try {
      await context.addCookies(await ownerCookies(origin));
    } catch {
      test.skip(true, 'Profile menu E2E requires the owner-session environment credentials.');
    }
    await context.addCookies([{ name: 'nox-age-status', value: 'ADULT', url: origin }]);
  });

  test('uses the grouped navigation and preserves tab aliases', async ({ page }) => {
    const nav = page.getByRole('navigation', { name: 'Navegação do Meu Espaço' });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/me', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Editar Perfil', exact: true })).toBeVisible();
    await expect(nav).not.toContainText('Visão Geral');
    const labels = await nav.locator('.me-nav-item').evaluateAll((items) =>
      items.map((item) => item.querySelector('span')?.textContent)
    );
    expect(labels).toEqual(navItems.map(([label]) => label));
    await expect(nav.locator('.nav-separator')).toHaveCount(2);
    await page.screenshot({ path: `${screenshots}/profile-menu-desktop.png`, fullPage: true });

    await page.goto('/me?tab=overview', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Editar Perfil', exact: true })).toBeVisible();

    await page.goto('/me?tab=cosmeticos', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Meus Cosméticos', exact: false })).toBeVisible();

    for (const [label, title] of navItems) {
      await nav.getByRole('button', { name: label }).click();
      await expect(page.getByRole('heading', { name: title, exact: false })).toBeVisible();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/me', { waitUntil: 'networkidle' });
    await expect(nav).toBeHidden();
    const mobileTrigger = page.getByRole('button', { name: 'Seção do Meu Espaço' });
    await expect(mobileTrigger).toBeVisible();
    await expect(mobileTrigger).toHaveAttribute('aria-expanded', 'false');
    await mobileTrigger.click();
    await expect(mobileTrigger).toHaveAttribute('aria-expanded', 'true');
    const drawer = page.locator('#me-mobile-sections-panel');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('.drawer-item')).toHaveCount(navItems.length);
    await drawer.getByRole('button', { name: 'Privacidade' }).click();
    await expect(page.getByRole('heading', { name: 'Privacidade', exact: true })).toBeVisible();
    await expect(drawer).toBeHidden();
    await page.screenshot({ path: `${screenshots}/profile-menu-mobile.png`, fullPage: true });
  });
});
