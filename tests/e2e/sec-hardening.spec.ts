import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const EVID = process.env.SEC_EVIDENCE_DIR ?? 'test-results/sec-hardening';
const ROUTES = ['/', '/dmca', '/privacidade', '/sobre'];
const PRERENDERED = ['/dmca', '/privacidade', '/sobre'];
const VIEWPORTS = [
	{ name: 'desktop', width: 1280, height: 800 },
	{ name: 'mobile', width: 390, height: 844 }
];

test.beforeAll(() => {
	mkdirSync(EVID, { recursive: true });
});

async function collectCspViolations(page: Page) {
	await page.addInitScript(() => {
		const w = window as unknown as { __cspViolations: string[] };
		w.__cspViolations = [];
		document.addEventListener('securitypolicyviolation', (e) => {
			w.__cspViolations.push(`${e.violatedDirective} | ${e.blockedURI} | ${e.sample}`);
		});
	});
}

for (const route of ROUTES) {
	test(`CSP sem violacoes e robots noindex em ${route}`, async ({ page }) => {
		await collectCspViolations(page);
		const consoleCsp: string[] = [];
		page.on('console', (msg) => {
			const t = msg.text();
			if (/content security policy|Refused to/i.test(t)) consoleCsp.push(t);
		});

		const response = await page.goto(route, { waitUntil: 'load' });
		expect(response, `resposta de ${route}`).not.toBeNull();
		// Prerendered pages are served as static assets (no hooks): they rely on the meta robots tag below.
		if (!PRERENDERED.includes(route)) expect(response!.headers()['x-robots-tag'] ?? '').toMatch(/noindex/);
		await expect(page.locator('meta[name="robots"][content*="noindex"]')).toHaveCount(1);
		await page.waitForTimeout(500);

		const violations = await page.evaluate(
			() => (window as unknown as { __cspViolations: string[] }).__cspViolations
		);
		expect(violations, `violacoes CSP em ${route}`).toEqual([]);
		expect(consoleCsp, `console CSP em ${route}`).toEqual([]);
	});
}

for (const vp of VIEWPORTS) {
	test.describe(`viewport ${vp.name}`, () => {
		test.use({ viewport: { width: vp.width, height: vp.height } });

		test(`rodape com 3 links legais (${vp.name})`, async ({ page }) => {
			await page.goto('/', { waitUntil: 'load' });
			const links = page.locator('footer.site-footer a[href="/dmca"], footer.site-footer a[href="/privacidade"], footer.site-footer a[href="/sobre"]');
			await expect(links).toHaveCount(3);
			await expect(page.locator('footer.site-footer a[href="/dmca"]')).toHaveCount(1);
			await expect(page.locator('footer.site-footer a[href="/privacidade"]')).toHaveCount(1);
			await expect(page.locator('footer.site-footer a[href="/sobre"]')).toHaveCount(1);
		});

		test(`/dmca h1 e mailto visivel + screenshot (${vp.name})`, async ({ page }) => {
			await page.goto('/dmca', { waitUntil: 'load' });
			await expect(page.locator('h1')).toHaveText('Copyright & DMCA Notice');
			await expect(page.locator('a[href="mailto:dmcaprojectnox@proton.me"]').first()).toBeVisible();
			await page.screenshot({ path: `${EVID}/S-006-dmca-${vp.name}.png`, fullPage: true });
		});
	});
}

test('robots.txt sem Sitemap e sitemap.xml nao 200', async ({ request }) => {
	const robots = await request.get('/robots.txt');
	expect(robots.status()).toBe(200);
	expect(await robots.text()).not.toMatch(/Sitemap:/i);
	const sitemap = await request.get('/sitemap.xml');
	expect(sitemap.status()).not.toBe(200);
});
