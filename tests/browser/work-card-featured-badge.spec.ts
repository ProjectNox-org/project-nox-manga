import { test, expect } from '@playwright/test';

const harnessHtml = `<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="margin:0;background:#07040d;color:#f5f0ff;font-family:system-ui,sans-serif"><div id="app"></div><script>globalThis.__sveltekit_dev={env:{}};</script><script type="module" src="/tests/fixtures/work-card-badges-entry.ts"></script></body></html>`;

const captureDir = process.env.CAPTURE_DIR;

// The card clips its own content (overflow:hidden), so page/document overflow
// checks miss this bug: the chips were cut inside the card media box.
const measureFeaturedCard = (el: Element) => {
  const card = el as HTMLElement;
  const media = card.querySelector('.card-media');
  const container = card.querySelector('.card-badges-top-right');
  const chip = card.querySelector('.featured-chip');
  const kind = card.querySelector('.kind-chip:not(.mobile-kind-chip)');
  const views = card.querySelector('.card-views-top-left');
  if (!(media instanceof HTMLElement) || !(chip instanceof HTMLElement)) {
    return { title: card.querySelector('.card-title')?.textContent ?? '', missing: true };
  }

  const rect = (node: Element | null) => (node ? node.getBoundingClientRect() : null);
  const mediaRect = media.getBoundingClientRect();
  const chipRect = chip.getBoundingClientRect();
  const kindRect = rect(kind);
  const viewsRect = rect(views);
  const style = getComputedStyle(chip);
  const hit = (x: number, y: number) => {
    const target = document.elementFromPoint(x, y);
    return !!target && (target === chip || chip.contains(target));
  };

  const previous = chip.style.pointerEvents;
  chip.style.pointerEvents = 'auto';
  const hitLeftEdge = hit(chipRect.left + 2, chipRect.top + chipRect.height / 2);
  const hitCenter = hit(chipRect.left + chipRect.width / 2, chipRect.top + chipRect.height / 2);
  chip.style.pointerEvents = previous;

  const overlaps = (a: DOMRect | null, b: DOMRect) =>
    !!a && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;

  return {
    title: card.querySelector('.card-title')?.textContent ?? '',
    featured: true,
    label: chip.textContent?.trim() ?? '',
    visible: style.display !== 'none' && style.visibility !== 'hidden' && chipRect.width > 0,
    chip: { left: chipRect.left, right: chipRect.right, top: chipRect.top, bottom: chipRect.bottom },
    media: { left: mediaRect.left, right: mediaRect.right, top: mediaRect.top, bottom: mediaRect.bottom },
    insideMedia:
      chipRect.left >= mediaRect.left - 0.5 &&
      chipRect.right <= mediaRect.right + 0.5 &&
      chipRect.top >= mediaRect.top - 0.5 &&
      chipRect.bottom <= mediaRect.bottom + 0.5,
    containerInsideMedia: container
      ? (() => {
          const r = container.getBoundingClientRect();
          return (
            r.left >= mediaRect.left - 0.5 &&
            r.right <= mediaRect.right + 0.5 &&
            r.top >= mediaRect.top - 0.5 &&
            r.bottom <= mediaRect.bottom + 0.5
          );
        })()
      : false,
    overlapsKind: overlaps(kindRect, chipRect),
    overlapsViews: overlaps(viewsRect, chipRect),
    hitLeftEdge,
    hitCenter
  };
};

// 768px is a real tablet width where the library grid squeezes cards to ~150px.
// Reserving space matters here: the badge row must wrap under the views counter
// instead of riding over it, for both short and long (abbreviated) view counts.
const measureCardTopBadges = (el: Element) => {
  const card = el as HTMLElement;
  const media = card.querySelector('.card-media');
  const views = card.querySelector('.card-views-top-left');
  const row = card.querySelector('.card-top-badges');
  if (!(media instanceof HTMLElement) || !(views instanceof HTMLElement) || !(row instanceof HTMLElement)) {
    throw new Error(`WorkCard markup missing in "${card.querySelector('.card-title')?.textContent ?? ''}"`);
  }

  const chips = Array.from(
    card.querySelectorAll('.card-badges-top-right .featured-chip, .card-badges-top-right .kind-chip')
  );
  const mediaRect = media.getBoundingClientRect();
  const inside = (rect: DOMRect) =>
    rect.left >= mediaRect.left - 0.5 &&
    rect.right <= mediaRect.right + 0.5 &&
    rect.top >= mediaRect.top - 0.5 &&
    rect.bottom <= mediaRect.bottom + 0.5;
  const overlaps = (a: DOMRect, b: DOMRect) =>
    a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;

  const viewsRect = views.getBoundingClientRect();
  const chipRects = chips.map((chip) => chip.getBoundingClientRect());

  return {
    title: card.querySelector('.card-title')?.textContent ?? '',
    cardWidth: mediaRect.width,
    viewsText: views.textContent?.trim() ?? '',
    chipCount: chips.length,
    viewsInsideMedia: inside(viewsRect),
    rowInsideMedia: inside(row.getBoundingClientRect()),
    chipsInsideMedia: chipRects.every(inside),
    overlapsViews: chipRects.some((rect) => overlaps(viewsRect, rect)),
    chipsOverlapEachOther: chipRects.some((a, i) => chipRects.some((b, j) => i !== j && overlaps(a, b)))
  };
};

test.describe('WorkCard featured chip', () => {
  test('stays whole inside the card in library and favorites at 1440px', async ({ page }) => {
    await page.route('**/qa-work-card-badges**', (route) =>
      route.fulfill({ contentType: 'text/html', body: harnessHtml })
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/qa-work-card-badges', { waitUntil: 'networkidle' });

    for (const section of ['library', 'favorites']) {
      const scope = page.locator(`[data-section="${section}"]`);
      const cards = scope.locator('.editorial-card');
      await expect(cards).toHaveCount(2);
      await expect(scope.locator('.featured-chip')).toHaveCount(1);

      const featured = scope.locator('.editorial-card', { has: page.locator('.featured-chip') });
      await expect(featured).toHaveCount(1);
      await featured.scrollIntoViewIfNeeded();

      const measured = await featured.evaluate(measureFeaturedCard);
      expect(measured, `${section}: featured chip must render`).toMatchObject({
        featured: true,
        visible: true,
        insideMedia: true,
        containerInsideMedia: true,
        overlapsKind: false,
        overlapsViews: false,
        hitLeftEdge: true,
        hitCenter: true,
        label: expect.stringContaining('Destaque')
      });

      if (captureDir) {
        await page.screenshot({ path: `${captureDir}/1440-${section}.png`, fullPage: true });
      }
    }
  });

  test('hides the desktop badge row without clipping it on mobile at 390px', async ({ page }) => {
    await page.route('**/qa-work-card-badges**', (route) =>
      route.fulfill({ contentType: 'text/html', body: harnessHtml })
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/qa-work-card-badges', { waitUntil: 'networkidle' });

    await expect(page.locator('.featured-chip')).toHaveCount(2);
    await expect(page.locator('.card-badges-top-right')).toHaveCount(4);

    const badges = page.locator('.card-badges-top-right');
    for (let index = 0; index < (await badges.count()); index += 1) {
      await expect(badges.nth(index)).toBeHidden();
    }

    // Mobile keeps the kind label in the card meta instead of the overlay row.
    for (const section of ['library', 'favorites']) {
      const scope = page.locator(`[data-section="${section}"]`);
      await expect(scope.locator('.mobile-kind-chip').first()).toBeVisible();
    }

    if (captureDir) {
      await page.screenshot({ path: `${captureDir}/390-mobile.png`, fullPage: true });
    }
  });

  test('keeps views counter and badges apart on a 768px tablet grid', async ({ page }) => {
    await page.route('**/qa-work-card-badges**', (route) =>
      route.fulfill({ contentType: 'text/html', body: harnessHtml })
    );
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto('/qa-work-card-badges', { waitUntil: 'networkidle' });

    for (const section of ['library', 'favorites']) {
      const scope = page.locator(`[data-section="${section}"]`);
      const cards = scope.locator('.editorial-card');
      await expect(cards).toHaveCount(2);
      await expect(scope.locator('.featured-chip')).toHaveCount(1);

      for (let index = 0; index < (await cards.count()); index += 1) {
        const card = cards.nth(index);
        await card.scrollIntoViewIfNeeded();
        const measured = await card.evaluate(measureCardTopBadges);
        expect(measured, `${section} card ${index}`).toMatchObject({
          viewsInsideMedia: true,
          rowInsideMedia: true,
          chipsInsideMedia: true,
          overlapsViews: false,
          chipsOverlapEachOther: false
        });
        expect(measured.chipCount, `${section} card ${index} chip count`).toBeGreaterThanOrEqual(1);
        // Proves the assertion runs against the narrow card from the bug report.
        expect(measured.cardWidth, `${section} card ${index} width`).toBeLessThan(200);
      }

      const featured = scope.locator('.editorial-card', { has: page.locator('.featured-chip') });
      const featuredMeasured = await featured.evaluate(measureCardTopBadges);
      expect(featuredMeasured.chipCount).toBe(2);
      expect(featuredMeasured.viewsText).toBe(section === 'library' ? '1000k' : '1.2M');

      if (captureDir) {
        await page.screenshot({ path: `${captureDir}/768-${section}.png`, fullPage: true });
      }
    }
  });
});
