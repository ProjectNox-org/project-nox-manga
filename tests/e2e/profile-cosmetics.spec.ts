import { expect, test } from '@playwright/test';
import { ownerCookies } from '../../scripts/owner-session.mjs';

const screenshots = 'test-results/screenshots';
const isBenignRequest = (url: string) => /favicon|analytics|googletagmanager|google-analytics/i.test(url);

test.describe('Profile cosmetics inventory', () => {
  test.beforeEach(async ({ context, page }, testInfo) => {
    const origin = new URL(testInfo.project.use.baseURL as string).origin;
    try {
      await context.addCookies(await ownerCookies(origin));
    } catch {
      test.skip(true, 'Profile cosmetics E2E requires the owner-session environment credentials.');
    }
    await context.addCookies([{ name: 'nox-age-status', value: 'ADULT', url: origin }]);
    page.on('console', (message) => {
      if (message.type() === 'error' && !isBenignRequest(message.location().url)) errors.push(message.text());
    });
    page.on('requestfailed', (request) => {
      if (!isBenignRequest(request.url())) failures.push(`${request.method()} ${request.url()}`);
    });
    page.on('response', (response) => {
      if (response.status() >= 400 && !isBenignRequest(response.url())) {
        failures.push(`${response.status()} ${response.url()}`);
      }
    });
  });

  const errors: string[] = [];
  const failures: string[] = [];

  test('filters and persists equipped cosmetics', async ({ page }) => {
    await page.goto('/me?tab=cosmeticos', { waitUntil: 'networkidle' });
    const toolbar = page.locator('.inventory-toolbar');
    const grid = page.locator('.cosmetics-grid');
    await expect(toolbar).toBeVisible();
    await expect(grid).toBeVisible();
    await page.screenshot({ path: `${screenshots}/profile-cosmetics-all.png`, fullPage: true });

    const pills = toolbar.getByRole('button');
    await expect(pills).toHaveCount(6);
    const categories = await pills.evaluateAll((buttons) =>
      buttons.map((button, index) => ({
        index,
        count: Number(button.querySelector('span')?.textContent || '0')
      }))
    );
    const populatedCategory = categories.find(({ index, count }) => index > 0 && count > 0);
    test.skip(!populatedCategory, 'The test account has no category with owned cosmetics.');
    if (!populatedCategory) return;
    await pills.nth(populatedCategory.index).click();
    await expect(grid.locator('.cosmetic-card')).toHaveCount(populatedCategory.count);

    const emptyCategory = categories.find(({ index, count }) => index > 0 && count === 0);
    if (emptyCategory) {
      await pills.nth(emptyCategory.index).click();
      await expect(page.getByText('Nenhum cosmético nesta categoria.')).toBeVisible();
    }

    await pills.first().click();
    const availableCards = grid.locator('.cosmetic-card:has(.status:not(.equipped))');
    const availableCount = await availableCards.count();
    test.skip(availableCount === 0, 'The test account has no non-equipped cosmetic to toggle.');
    const itemName = await availableCards.first().locator('h3').innerText();
    const itemCard = () =>
      grid.locator('.cosmetic-card').filter({ has: page.getByRole('heading', { name: itemName, exact: true }) }).first();

    await itemCard().getByRole('button', { name: 'Equipar' }).click();
    await expect(itemCard().getByText('Equipado', { exact: true })).toBeVisible();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(itemCard().getByText('Equipado', { exact: true })).toBeVisible();

    await itemCard().getByRole('button', { name: 'Desequipar' }).click();
    await expect(itemCard().getByText('Disponível', { exact: true })).toBeVisible();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(itemCard().getByText('Disponível', { exact: true })).toBeVisible();
    await page.screenshot({ path: `${screenshots}/profile-cosmetics-filtered.png`, fullPage: true });

    await page.goto('/loja', { waitUntil: 'networkidle' });
    await page.screenshot({ path: `${screenshots}/loja-reference.png`, fullPage: true });
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
  });
});
