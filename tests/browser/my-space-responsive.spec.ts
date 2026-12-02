import { test, expect } from '@playwright/test';

for (const width of [320, 360, 390, 412, 430, 768, 1024, 1366, 1440, 1920]) {
  test(`Meu Espaço remains usable at ${width}px`, async ({ page }, testInfo) => {
    await page.route('**/qa-my-space**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><div id="my-space"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/my-space-entry.ts"></script></body></html>'
      })
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/qa-my-space', { waitUntil: 'networkidle' });

    await expect(page.getByRole('heading', { name: /Leitor com nome/i })).toBeVisible();
    await expect(page.getByRole('link', { name: /Ver perfil público/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Editar Perfil' })).toBeVisible();
    if (width <= 1023) {
      await expect(page.getByRole('button', { name: 'Seção do Meu Espaço' })).toBeVisible();
      await expect(page.getByRole('navigation', { name: 'Atalhos das seções do Meu Espaço' })).toBeVisible();
    } else {
      await expect(page.getByRole('navigation', { name: 'Navegação do Meu Espaço' })).toBeVisible();
    }

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    if (width <= 412) {
      const publicLink = page.getByRole('link', { name: /Ver perfil público/i });
      const box = await publicLink.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(42);
    }

    await page.screenshot({ path: testInfo.outputPath(`my-space-${width}.png`), fullPage: true });
  });
}

for (const width of [360, 1440]) {
  test(`profile media remains a local draft at ${width}px`, async ({ page }, testInfo) => {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.route('**/qa-my-space**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><div id="my-space"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/my-space-entry.ts"></script></body></html>'
      })
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/qa-my-space', { waitUntil: 'networkidle' });
    if (width <= 1023) {
      await page.getByRole('navigation', { name: 'Atalhos das seções do Meu Espaço' }).getByRole('button', { name: /Editar Perfil/i }).click();
    } else {
      await page.getByRole('button', { name: /Editar Perfil/i }).click();
    }
    await expect(page.getByRole('heading', { name: 'Editar Perfil' })).toBeVisible();

    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'avatar.gif',
      mimeType: 'image/gif',
      buffer: gif
    });
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('button', { name: /Salvar Enquadramento/i }).click();
    await expect(page.getByText(/pronto para prévia/i)).toBeVisible();
    await expect(page.locator('img[src^="blob:"]')).toBeVisible();
    expect(requests.some((url) => /\/api\/(avatar|banner)/.test(url))).toBe(false);
    await page.screenshot({ path: testInfo.outputPath(`profile-draft-${width}.png`), fullPage: true });

    await page.getByRole('button', { name: /Cancelar alterações/i }).click();
    await expect(page.getByText(/perfil oficial não foi modificado/i)).toBeVisible();
    await expect(page.locator('img[src^="blob:"]')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

for (const width of [320, 1440]) {
  test(`account settings views fit and stay separated at ${width}px`, async ({ page }, testInfo) => {
    await page.route('**/qa-my-space**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><div id="my-space"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/my-space-entry.ts"></script></body></html>'
      })
    );
    await page.setViewportSize({ width, height: 900 });

    await page.goto('/qa-my-space?account=privacy', { waitUntil: 'networkidle' });
    await expect(page.getByRole('heading', { name: 'Preferências de privacidade' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Privacidade', exact: true })).toHaveCount(0);
    for (const name of [
      'blur_nsfw',
      'privacy_show_achievements',
      'privacy_show_cosmetics',
      'privacy_show_favorites',
      'privacy_show_reading_history',
      'privacy_show_scans'
    ]) {
      await expect(page.locator(`input[name="${name}"]`)).toHaveCount(1);
    }
    await expect(page.locator('select[name="privacy_scan_mode"]')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`account-privacy-${width}.png`), fullPage: true });

    await page.goto('/qa-my-space?account=account', { waitUntil: 'networkidle' });
    await expect(page.locator('input[name="privacy_show_achievements"]')).toHaveCount(0);
    await expect(page.locator('details.disclosure')).toHaveCount(3);
    await expect(page.locator('details.disclosure[open]')).toHaveCount(0);
    const columns = await page
      .locator('.account-settings')
      .evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(' ').length);
    expect(columns).toBe(width >= 900 ? 2 : 1);
    await page.locator('summary').filter({ hasText: 'Alterar senha' }).click();
    await expect(page.locator('details.disclosure[open]')).toHaveCount(1);
    await expect(page.getByText('Este dispositivo', { exact: true })).toBeVisible();

    const sessionRows = page.locator('#session-list .session-row');
    const sessionToggle = page.locator('#session-list-toggle');
    await expect(sessionRows).toHaveCount(4);
    await expect(sessionToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(sessionToggle).toContainText('Ver todas as 9 sessões');
    if (width >= 900) {
      const ratio = await page.locator('.settings-card.sessions').evaluate(
        (element) => element.getBoundingClientRect().width / element.parentElement!.getBoundingClientRect().width
      );
      expect(ratio).toBeGreaterThan(0.9);
    }
    await sessionToggle.click();
    await expect(sessionToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(sessionRows).toHaveCount(9);
    await expect(sessionToggle).toBeFocused();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath(`account-sessions-expanded-${width}.png`), fullPage: true });
    await sessionToggle.click();
    await expect(sessionRows).toHaveCount(4);

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath(`account-settings-${width}.png`), fullPage: true });
  });
}

test('account settings keeps disclosure and typed state when switching views', async ({ page }) => {
  await page.route('**/qa-my-space**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><div id="my-space"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/my-space-entry.ts"></script></body></html>'
    })
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/qa-my-space?account=account', { waitUntil: 'networkidle' });

  await page.locator('summary').filter({ hasText: 'Alterar @usuário' }).click();
  await expect(page.locator('details.disclosure[open]')).toHaveCount(1);
  await page.locator('input[name="newUsername"]').fill('leitor_teste_novo');

  await page.getByRole('button', { name: 'ver privacidade' }).click();
  await expect(page.getByRole('heading', { name: 'Preferências de privacidade' })).toBeVisible();

  await page.getByRole('button', { name: 'ver conta' }).click();
  await expect(page.locator('details.disclosure[open]')).toHaveCount(1);
  await expect(page.locator('input[name="newUsername"]')).toHaveValue('leitor_teste_novo');
});
