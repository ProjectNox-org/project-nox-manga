import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';

const OUT_DIR = process.env.SAVE_USERNAME_SCREENSHOTS === '1'
  ? '/home/awerkori/Downloads/Project-Nox-Username-Fix'
  : null;

for (const vp of [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 }
]) {
  test(`@ prefix never overlaps #new-username input on ${vp.name} (${vp.width}px)`, async ({ page }, testInfo) => {
    if (OUT_DIR) fs.mkdirSync(OUT_DIR, { recursive: true });

    await page.route('**/qa-my-space**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><div id="my-space"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/my-space-entry.ts"></script></body></html>'
      })
    );

    await page.route('**/api/auth/check-username**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ available: true, reason: '' })
      })
    );

    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto('/qa-my-space?account=account', { waitUntil: 'networkidle' });

    const disclosure = page.locator('#disclosure-username');
    await expect(disclosure).toBeVisible();
    await disclosure.click();

    const wrap = page.locator('.username-wrap');
    const prefix = wrap.locator('span');
    const input = page.locator('#new-username');

    await expect(prefix).toBeVisible();
    await expect(input).toBeVisible();
    await expect(prefix).toHaveText('@');

    const saveShot = async (stage: 'empty' | 'typing' | 'filled') => {
      const target = OUT_DIR
        ? path.join(OUT_DIR, `${vp.name}_${stage}.png`)
        : testInfo.outputPath(`${vp.name}_${stage}.png`);
      await wrap.locator('..').screenshot({ path: target });
    };

    const assertNoOverlap = async () => {
      const metrics = await page.evaluate(() => {
        const w = document.querySelector('.username-wrap') as HTMLElement;
        const s = w.querySelector('span') as HTMLElement;
        const i = w.querySelector('input') as HTMLInputElement;
        const wRect = w.getBoundingClientRect();
        const sRect = s.getBoundingClientRect();
        const iRect = i.getBoundingClientRect();
        const csWrap = getComputedStyle(w);
        const csInput = getComputedStyle(i);
        return {
          display: csWrap.display,
          wrapLeft: wRect.left,
          prefixRight: sRect.right,
          inputLeft: iRect.left,
          paddingLeft: parseFloat(csInput.paddingLeft || '0'),
          overflow: document.documentElement.scrollWidth > window.innerWidth
        };
      });
      expect(metrics.display).toBe('flex');
      expect(metrics.prefixRight).toBeLessThanOrEqual(metrics.inputLeft + 0.5);
      expect(metrics.overflow).toBe(false);
    };

    // 1. Empty state
    await assertNoOverlap();
    await saveShot('empty');

    // 2. Actively typing mid-word (focused, cursor moving)
    await input.click();
    await input.pressSequentially('awerk', { delay: 25 });
    await expect(input).toHaveValue('awerk');
    await assertNoOverlap();
    await saveShot('typing');

    // 3. Complete typing + validation + cursor & text selection check
    await input.pressSequentially('ori3', { delay: 25 });
    await expect(input).toHaveValue('awerkori3');
    await expect(page.locator('.username-available')).toHaveText('Disponível');

    const sel = await input.evaluate((el: HTMLInputElement) => {
      const endPos = el.selectionStart;
      el.select();
      return { endPos, selStart: el.selectionStart, selEnd: el.selectionEnd };
    });
    expect(sel.endPos).toBe(9);
    expect(sel.selStart).toBe(0);
    expect(sel.selEnd).toBe(9);

    await assertNoOverlap();
    await saveShot('filled');
  });
}
