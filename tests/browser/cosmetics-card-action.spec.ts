import { test, expect } from '@playwright/test';

const harnessHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d"><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/cosmetics-entry.ts"></script></body></html>`;

const evidenceDir =
  '/home/awerkori/.local/share/opencode/nox-workspace/relatorios/nox-perfil-evidencias/correcao-cosmetico';

// The card clips its own content (overflow:hidden), so viewport/document overflow
// checks miss the bug: the action button was cut inside the card.
// Measured per card after scrolling it into view, so elementFromPoint can prove
// the whole button (including its right edge) is hit-testable and not clipped.
const measureCard = (el: Element) => {
  const cardRect = el.getBoundingClientRect();
  const button = el.querySelector('.card-footer button');
  const status = el.querySelector('.status');
  if (!(button instanceof HTMLElement) || !(status instanceof HTMLElement)) {
    return { name: el.querySelector('h3')?.textContent ?? '', missing: true };
  }
  const buttonRect = button.getBoundingClientRect();
  const statusRect = status.getBoundingClientRect();
  const probe = (x: number, y: number) => {
    const hit = document.elementFromPoint(x, y);
    return !!hit && button.contains(hit);
  };
  const style = getComputedStyle(button);
  return {
    name: el.querySelector('h3')?.textContent ?? '',
    equipped: el.classList.contains('equipped'),
    card: { left: cardRect.left, right: cardRect.right, width: cardRect.width },
    button: {
      left: buttonRect.left,
      right: buttonRect.right,
      top: buttonRect.top,
      bottom: buttonRect.bottom,
      width: buttonRect.width,
      height: buttonRect.height,
      label: button.textContent?.trim() ?? '',
      visible: style.visibility !== 'hidden' && style.display !== 'none' && buttonRect.width > 0
    },
    status: { text: status.textContent?.trim() ?? '', right: statusRect.right, bottom: statusRect.bottom },
    insideCard:
      buttonRect.left >= cardRect.left - 0.5 &&
      buttonRect.right <= cardRect.right + 0.5 &&
      buttonRect.top >= cardRect.top - 0.5 &&
      buttonRect.bottom <= cardRect.bottom + 0.5,
    hitCenter: probe(buttonRect.left + buttonRect.width / 2, buttonRect.top + buttonRect.height / 2),
    hitRightEdge: probe(buttonRect.right - 3, buttonRect.top + buttonRect.height / 2),
    overlapsStatus: statusRect.right > buttonRect.left + 0.5 && statusRect.bottom > buttonRect.top + 0.5
  };
};

for (const width of [320, 390, 1440]) {
  test(`cosmetics card action button stays whole and clickable at ${width}px`, async ({ page }) => {
    await page.route('**/qa-cosmetics**', (route) =>
      route.fulfill({ contentType: 'text/html', body: harnessHtml })
    );
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/qa-cosmetics', { waitUntil: 'networkidle' });

    const cards = page.locator('.cosmetic-card');
    await expect(cards.first()).toBeVisible();
    await expect(page.locator('.cosmetic-card.equipped')).toHaveCount(5);

    const buttons = page.locator('.cosmetic-card .card-footer button');
    await expect(buttons).toHaveCount(9);
    for (const button of await buttons.all()) {
      await expect(button).toBeVisible();
      await expect(button).toBeEnabled();
      await expect(button).toHaveAccessibleName(/^(Equipar|Desequipar)$/);
    }

    const equippedCard = page.locator('.cosmetic-card.equipped').first();
    await expect(equippedCard.locator('.status')).toHaveText('Equipado');
    await expect(equippedCard.locator('.card-footer button')).toHaveText(/Desequipar/);

    const measured = [];
    for (let index = 0; index < (await cards.count()); index += 1) {
      const card = cards.nth(index);
      await card.scrollIntoViewIfNeeded();
      measured.push(await card.evaluate(measureCard));
    }
    const broken = measured.filter(
      (card) =>
        'missing' in card ||
        !card.insideCard ||
        !card.button.visible ||
        !card.hitCenter ||
        !card.hitRightEdge ||
        card.overlapsStatus ||
        card.button.height < 36 ||
        card.button.width < 60
    );
    expect(broken, JSON.stringify(measured, null, 2)).toEqual([]);

    const outside = measured.filter((card) => !('missing' in card) && (card.card.left < -0.5 || card.card.right > width + 0.5));
    expect(outside, JSON.stringify(measured.map((card) => card.card ?? card))).toEqual([]);

    await equippedCard.screenshot({ path: `${evidenceDir}/${width}-equipped-card.png` });
    await page.locator('.cosmetics-grid').screenshot({ path: `${evidenceDir}/${width}-grid.png` });
  });
}

test('equipped action still posts the unequip payload', async ({ page }) => {
  await page.route('**/qa-cosmetics**', (route) =>
    route.fulfill({ contentType: 'text/html', body: harnessHtml })
  );
  let payload: unknown = null;
  await page.route('**/api/shop/equip', async (route) => {
    payload = route.request().postDataJSON();
    await route.fulfill({ contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/qa-cosmetics', { waitUntil: 'networkidle' });

  await page.locator('.cosmetic-card.equipped .card-footer button').first().click();
  await expect.poll(() => payload).toEqual({ kind: 'AVATAR_FRAME', itemId: '' });
});
