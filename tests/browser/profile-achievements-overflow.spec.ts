import { test, expect } from '@playwright/test';

const harnessHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/achievements-entry.ts"></script></body></html>`;

for (const width of [320, 390, 430, 1440]) {
  test(`achievements catalog cards stay inside the viewport at ${width}px`, async ({ page }, testInfo) => {
    await page.route('**/qa-achievements**', (route) =>
      route.fulfill({ contentType: 'text/html', body: harnessHtml })
    );
    await page.setViewportSize({ width, height: 640 });
    await page.goto('/qa-achievements', { waitUntil: 'networkidle' });

    if (width <= 1023) {
      await page.getByRole('navigation', { name: 'Atalhos das seções do Meu Espaço' }).getByRole('button', { name: /Conquistas/i }).click();
    } else {
      await page.getByRole('button', { name: /Conquistas/i }).click();
    }
    const cards = page.locator('.ach-catalog-card');
    await expect(cards.first()).toBeVisible();
    expect(await cards.count()).toBeGreaterThanOrEqual(4);

    const overflow = await page.evaluate(() => {
      const innerWidth = window.innerWidth;
      const cards = Array.from(document.querySelectorAll('.ach-catalog-card')).map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width };
      });
      return {
        innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        outside: cards.filter((c) => c.left < 0 || c.right > innerWidth + 0.5),
        cards
      };
    });

    expect(overflow.outside, JSON.stringify(overflow.cards)).toEqual([]);
    expect(overflow.docScrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
    expect(overflow.bodyScrollWidth).toBeLessThanOrEqual(overflow.innerWidth);

    await page.screenshot({ path: testInfo.outputPath(`achievements-${width}.png`), fullPage: true });
  });
}
