import { expect, test } from '@playwright/test';

const screenshots = 'test-results/screenshots';
const isBenignUrl = (url: string) =>
  /favicon|analytics|googletagmanager|google-analytics|cloudflareinsights/i.test(url);

const parseXp = (text: string) => Number(text.replace(/[^\d]/g, ''));

test.describe('Shop purchase and cosmetic equip', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ context }, testInfo) => {
    const email = process.env.TEST_ACCOUNT_EMAIL;
    const password = process.env.TEST_ACCOUNT_PASSWORD;
    test.skip(!email || !password, 'Authenticated shop E2E requires TEST_ACCOUNT_EMAIL/TEST_ACCOUNT_PASSWORD');

    const origin = new URL(testInfo.project.use.baseURL as string).origin;
    await context.addCookies([{ name: 'nox-age-status', value: 'ADULT', url: origin }]);
  });

  test('purchases an unowned frame once and persists its equipment', async ({ page }) => {
    test.setTimeout(120_000);
    const email = process.env.TEST_ACCOUNT_EMAIL!;
    const password = process.env.TEST_ACCOUNT_PASSWORD!;
    const errors: string[] = [];
    const failures: string[] = [];

    page.on('console', (message) => {
      if (
        message.type() === 'error' &&
        !isBenignUrl(message.location().url) &&
        !/cloudflareinsights/.test(message.text()) &&
        // Browser-generated resource noise (edge 502s on media), not an app error.
        !/Failed to load resource/.test(message.text())
      ) {
        errors.push(message.text());
      }
    });
    page.on('requestfailed', (request) => {
      const aborted = request.failure()?.errorText === 'net::ERR_ABORTED';
      if (!aborted && !isBenignUrl(request.url()) && !/\/media\//.test(request.url())) failures.push(`${request.method()} ${request.url()}`);
    });
    page.on('response', (response) => {
      if (response.status() >= 400 && !isBenignUrl(response.url())) {
        if (!/\/media\//.test(response.url())) failures.push(`${response.status()} ${response.request().method()} ${response.url()}`);
      }
    });

    await page.goto('/entrar', { waitUntil: 'networkidle' });
    await page.getByLabel('E-mail').fill(email);
    await page.locator('input[name="password"]').fill(password);
    await Promise.all([
      page.waitForURL(/\/biblioteca(?:\?|$)/),
      page.getByRole('button', { name: 'Entrar na Nox' }).click()
    ]);

    await page.goto('/loja', { waitUntil: 'networkidle' });
    await page.screenshot({ path: `${screenshots}/loja-desktop.png`, fullPage: true });

    const balance = page.locator('.xp-amount').first();
    const beforeXp = parseXp(await balance.innerText());
    await page.getByRole('button', { name: /Molduras/ }).click();
    await page.locator('#sort-select').selectOption('price_asc');

    const insufficientPurchase = page.locator('.shop-card .btn-action.buy:disabled', { hasText: 'Faltam' });
    if (await insufficientPurchase.count()) {
      await expect(insufficientPurchase.first()).toBeDisabled();
    } else {
      test.info().annotations.push({
        type: 'coverage',
        description: 'No insufficient-XP frame was visible for this account.'
      });
    }

    const purchasableFrames = page.locator('.shop-card').filter({
      has: page.locator('.btn-action.buy:not([disabled])')
    });
    test.skip(
      (await purchasableFrames.count()) === 0,
      'The test account has no affordable unowned avatar frame.'
    );

    const purchasedName = await purchasableFrames.first().locator('.item-name').innerText();
    const purchasedPrice = parseXp(await purchasableFrames.first().locator('.xp-price').innerText());
    const purchasedCard = () =>
      page.locator('.shop-card').filter({
        has: page.getByRole('heading', { name: purchasedName, exact: true })
      }).first();

    const purchaseResponse = page.waitForResponse(
      (response) =>
        response.url().includes('/api/shop/purchase') &&
        response.request().method() === 'POST'
    );
    await purchasedCard().getByRole('button', { name: 'Adquirir' }).click();
    const purchaseResult = await purchaseResponse;
    expect(purchaseResult.status(), `${purchaseResult.status()} ${await purchaseResult.text()}`).toBe(200);
    const purchaseBody = await purchaseResult.json();
    const purchasedItemId: string = purchaseBody.item_id;
    await expect(purchasedCard().getByText('Adquirido', { exact: true })).toBeVisible();
    await expect(purchasedCard().getByRole('button', { name: 'Equipar' })).toBeVisible();
    await page.screenshot({ path: `${screenshots}/shop-purchased.png`, fullPage: true });

    await page.reload({ waitUntil: 'networkidle' });
    await expect(purchasedCard().getByText('Adquirido', { exact: true })).toBeVisible();
    const afterPurchaseXp = parseXp(await balance.innerText());
    // The first purchase can also unlock an achievement that grants XP, so the net
    // movement must stay between "nothing charged" and the full price.
    expect(afterPurchaseXp).toBeLessThanOrEqual(beforeXp);
    expect(afterPurchaseXp).toBeGreaterThanOrEqual(beforeXp - purchasedPrice);

    await expect(purchasedCard().locator('.btn-action.buy')).toHaveCount(0);
    await expect(parseXp(await balance.innerText())).toBe(afterPurchaseXp);

    // Buying the same item again must not charge XP a second time.
    const duplicate = await page.request.post(new URL('/api/shop/purchase', page.url()).toString(), {
      headers: { Origin: new URL(page.url()).origin },
      data: { itemId: purchasedItemId }
    });
    expect(duplicate.status(), await duplicate.text()).toBe(200);
    expect((await duplicate.json()).already_owned).toBe(true);
    await page.reload({ waitUntil: 'networkidle' });
    expect(parseXp(await balance.innerText())).toBe(afterPurchaseXp);

    await page.goto('/me?tab=cosmeticos', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Molduras/ }).click();
    const inventoryCard = () =>
      page.locator('.cosmetic-card').filter({
        has: page.getByRole('heading', { name: purchasedName, exact: true })
      }).first();

    await expect(inventoryCard()).toBeVisible();
    await inventoryCard().getByRole('button', { name: 'Equipar' }).click();
    await expect(inventoryCard().getByText('Equipado', { exact: true })).toBeVisible();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(inventoryCard().getByText('Equipado', { exact: true })).toBeVisible();
    await expect(page.locator('.header-avatar-col .avatar-frame-overlay')).not.toHaveCount(0);
    await page.screenshot({ path: `${screenshots}/profile-equipped.png`, fullPage: true });

    const otherAvailableFrames = page
      .locator('.cosmetic-card')
      .filter({ has: page.getByText('Disponível', { exact: true }) })
      .filter({ hasNot: page.getByRole('heading', { name: purchasedName, exact: true }) });
    if (await otherAvailableFrames.count()) {
      // The card filter is state-dependent, so pin the second frame by its name.
      const otherName = (await otherAvailableFrames.first().getByRole('heading').first().innerText()).trim();
      const otherFrame = () =>
        page
          .locator('.cosmetic-card')
          .filter({ has: page.getByRole('heading', { name: otherName, exact: true }) })
          .first();
      await otherFrame().getByRole('button', { name: 'Equipar' }).click();
      await expect(otherFrame().getByText('Equipado', { exact: true })).toBeVisible();
      await otherFrame().getByRole('button', { name: 'Desequipar' }).click();
      await expect(otherFrame().getByText('Disponível', { exact: true })).toBeVisible();
    } else {
      test.info().annotations.push({
        type: 'coverage',
        description: 'No second owned avatar frame was available to swap.'
      });
      await inventoryCard().getByRole('button', { name: 'Desequipar' }).click();
    }

    await expect(inventoryCard().getByText('Disponível', { exact: true })).toBeVisible();
    await page.reload({ waitUntil: 'networkidle' });
    await expect(inventoryCard().getByText('Disponível', { exact: true })).toBeVisible();
    await expect(page.locator('.header-avatar-col .avatar-frame-overlay')).toHaveCount(0);

    await page.goto('/loja', { waitUntil: 'networkidle' });
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/loja', { waitUntil: 'networkidle' });
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)
      )
      .toBe(true);
    await page.screenshot({ path: `${screenshots}/loja-mobile.png`, fullPage: true });

    await page.goto('/me?tab=cosmeticos', { waitUntil: 'networkidle' });
    await expect
      .poll(() =>
        page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)
      )
      .toBe(true);
    await page.screenshot({ path: `${screenshots}/profile-cosmetics-mobile.png`, fullPage: true });
  });
});
