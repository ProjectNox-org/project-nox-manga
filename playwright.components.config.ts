import { defineConfig } from '@playwright/test';

const port = process.env.PLAYWRIGHT_PORT || '5173';
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/browser',
  // Specs that hit https://projectnox.org live get 403 (Cloudflare R1, BR-only) on non-BR CI runners;
  // CI sets NOX_LIVE_GEO_BLOCKED=1 and asserts that 403 instead. They still run from a BR network.
  testIgnore: process.env.NOX_LIVE_GEO_BLOCKED
    ? /(antigravity-mobile-responsive|capture-middle|live-smoke|opengraph|visual-audit|visual-supreme2)\.spec\.ts$/
    : undefined,
  // Browser fixtures share one Vite development server. Parallel workers can
  // race its dependency optimizer and leave a fixture module on a transient
  // 5xx; keep this visual suite deterministic rather than skipping coverage.
  workers: 1,
  fullyParallel: false,
  use: { baseURL, headless: true },
  webServer: {
    command: `npm run dev -- --port ${port} --strictPort`,
    env: { NOX_COMPONENT_TEST: '1' },
    url: `${baseURL}/@vite/client`,
    reuseExistingServer: true
  },
  reporter: 'list'
});
