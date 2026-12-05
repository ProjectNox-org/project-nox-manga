import { expect, test } from '@playwright/test';

// B-024: a cover that fails to load becomes the Nox symbol with an explicit "Capa indisponível" label.
test('a broken cover falls back to the brand symbol with an explicit label', async ({ page }) => {
  await page.route('**/preview-cover*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' })
  );
  await page.route('**/media/missing*', (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto('/preview-cover');
  const result = await page.evaluate(async () => {
    const modulePath = '/src/lib/cover-fallback.ts';
    const { coverFallback } = await import(/* @vite-ignore */ modulePath);
    const img = document.createElement('img');
    img.addEventListener('error', coverFallback);
    document.body.append(img);
    await new Promise<void>((resolve) => {
      img.addEventListener('load', () => resolve());
      img.src = '/media/missing?size=thumb';
    });
    return { src: img.getAttribute('src'), title: img.title, alt: img.alt, width: img.naturalWidth };
  });
  expect(result.src).toBe('/brand/nox-symbol.webp?v=3');
  expect(result.title).toBe('Capa indisponível');
  expect(result.alt).toBe('Capa indisponível');
  expect(result.width).toBeGreaterThan(0);
});
