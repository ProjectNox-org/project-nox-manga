import { expect, test } from '@playwright/test';

// B-030: Chromium crops WebP canvases to 16383 px, so a webtoon strip lost everything below that line.
test('tall chapter pages are split into WebP slices without losing pixels', async ({ page }) => {
  await page.route('**/preview-slices*', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' })
  );
  await page.goto('/preview-slices');
  const result = await page.evaluate(async () => {
    const modulePath = '/src/lib/uploads.ts'; // served by the Vite dev server, not resolvable by tsc
    const { normalizePageSlices, normalizePage } = await import(/* @vite-ignore */ modulePath);
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 30000;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 800, 30000);
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 29900, 800, 100); // content that the old encoder dropped
    const png: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    const file = new File([png], 'tira.png', { type: 'image/png' });

    const slices = await normalizePageSlices(file);
    const dims = [];
    for (const s of slices) {
      const bm = await createImageBitmap(s);
      dims.push({ type: s.type, w: bm.width, h: bm.height });
    }
    const last = await createImageBitmap(slices.at(-1)!);
    const probe = document.createElement('canvas');
    probe.width = last.width;
    probe.height = last.height;
    const pctx = probe.getContext('2d')!;
    pctx.drawImage(last, 0, 0);
    const [r, g] = pctx.getImageData(400, last.height - 50, 1, 1).data;
    const refused = await normalizePage(file).then(() => 'accepted', (e: Error) => String(e.message));
    return { dims, bottomIsRed: r > 200 && g < 60, refused };
  });
  expect(result.dims).toEqual([
    { type: 'image/webp', w: 800, h: 16000 },
    { type: 'image/webp', w: 800, h: 14000 },
  ]);
  expect(result.bottomIsRed).toBe(true);
  expect(result.refused).toContain('excede o limite do WebP');
});
