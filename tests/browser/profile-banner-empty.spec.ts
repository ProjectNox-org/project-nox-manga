import { test, expect } from '@playwright/test';

const harnessHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><div id="my-space"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/my-space-entry.ts"></script></body></html>`;

// The harness has banner_id: null, so this covers the empty banner state.
for (const width of [320, 390, 430, 1440]) {
  test(`empty banner state keeps the placeholder clear of the upload button at ${width}px`, async ({ page }) => {
    await page.route('**/qa-my-space**', (route) =>
      route.fulfill({ contentType: 'text/html', body: harnessHtml })
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/qa-my-space', { waitUntil: 'networkidle' });

    if (width <= 1023) {
      await page.getByRole('navigation', { name: 'Atalhos das seções do Meu Espaço' }).getByRole('button', { name: /Editar Perfil/i }).click();
    } else {
      await page.getByRole('button', { name: /Editar Perfil/i }).click();
    }
    await expect(page.getByRole('heading', { name: 'Editar Perfil' })).toBeVisible();

    const placeholder = page.locator('.banner-preview-box .banner-preview-placeholder');
    const uploadButton = page.locator('.banner-preview-box .banner-upload-button');
    await expect(placeholder).toBeVisible();
    await expect(uploadButton).toBeVisible();

    const boxes = await page.evaluate(() => {
      const rect = (selector: string) => {
        const el = document.querySelector(selector)!;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      return {
        placeholder: rect('.banner-preview-box .banner-preview-placeholder'),
        button: rect('.banner-preview-box .banner-upload-button')
      };
    });

    const overlaps =
      boxes.placeholder.x < boxes.button.x + boxes.button.width &&
      boxes.placeholder.x + boxes.placeholder.width > boxes.button.x &&
      boxes.placeholder.y < boxes.button.y + boxes.button.height &&
      boxes.placeholder.y + boxes.placeholder.height > boxes.button.y;
    expect(overlaps, JSON.stringify(boxes)).toBe(false);
    // Touch target stays usable.
    expect(boxes.button.height).toBeGreaterThanOrEqual(40);
  });
}
