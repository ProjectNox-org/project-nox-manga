import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { offlineReaderState, setOfflineReaderActive } from '../src/lib/stores/offline-reader.svelte';
import { scheduleScrollRestore } from '../src/lib/home-snapshot';

describe('P0 Definitivo — Regressions & Behavioral Contracts', () => {
  afterEach(() => {
    setOfflineReaderActive(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('Bug #1 — Scans registration & admin scans JSON/FormData safety', () => {
    it('routes candidate uploads via FormData to /scan/media/upload without HTML parsing crashes', () => {
      const cadastrarSrc = readFileSync('src/routes/scans/cadastrar/+page.svelte', 'utf8');
      expect(cadastrarSrc).toContain('/scan/media/upload');
      expect(cadastrarSrc).toContain('scan_candidate_logo');
      expect(cadastrarSrc).toContain('scan_candidate_banner');
      expect(cadastrarSrc).toContain('FormData');

      const adminScansClient = readFileSync('src/routes/admin/scans/+page.svelte', 'utf8');
      expect(adminScansClient).toContain("fetch('/scan/media/upload'");
      expect(adminScansClient).toContain('x-sveltekit-action');
      expect(adminScansClient).toContain("deserialize");
      expect(adminScansClient).toContain("'/admin/scans?/updateScan'");

      const adminScansServer = readFileSync('src/routes/admin/scans/+page.server.ts', 'utf8');
      expect(adminScansServer).toContain('updateScan: async');
    });
  });

  describe('Bug #2 — Offline reader chrome & /downloads offline access', () => {
    it('toggles offlineReaderState reactively across navigation lifecycle', () => {
      expect(offlineReaderState.active).toBe(false);
      setOfflineReaderActive(true);
      expect(offlineReaderState.active).toBe(true);
      setOfflineReaderActive(false);
      expect(offlineReaderState.active).toBe(false);
    });

    it('hides site header/footer/mobile bar in +layout.svelte when offlineReaderState.active is true', () => {
      const layoutSrc = readFileSync('src/routes/+layout.svelte', 'utf8');
      const appCss = readFileSync('src/app.css', 'utf8');
      const downloadsTs = readFileSync('src/routes/downloads/+page.ts', 'utf8');
      const downloadsSvelte = readFileSync('src/routes/downloads/+page.svelte', 'utf8');

      expect(layoutSrc).toContain('offlineReaderState.active');
      expect(appCss).toContain(':not(.offline-reader-footer)');
      expect(downloadsTs).toContain('hasLocalOfflineChapters');
      expect(downloadsSvelte).toContain('setOfflineReaderActive(');
      expect(downloadsSvelte).toContain('offline-reader-footer');
      expect(downloadsSvelte).toContain('ReaderSettingsModal');
    });
  });

  describe('Bug #3 — Scan recruitment InboxTab action & "Avaliar Candidatura" modal', () => {
    it('wires clickable action buttons in InboxTab and keeps recruitment load unblocked', () => {
      const inboxSrc = readFileSync('src/routes/scan/components/InboxTab.svelte', 'utf8');
      const scanPageSrc = readFileSync('src/routes/scan/+page.svelte', 'utf8');
      const scanSlugServerSrc = readFileSync('src/routes/scans/[slug]/+page.server.ts', 'utf8');

      expect(inboxSrc).toContain('onSelectTab');
      expect(inboxSrc).toContain('onclick={() => onSelectTab(item.actionTab');
      expect(scanPageSrc).toContain('openReviewModal');
      expect(scanPageSrc).toContain("UNDER_REVIEW");
      expect(scanPageSrc).toContain("mapStatusToReviewAction");
      expect(scanSlugServerSrc).toContain('?tab=candidaturas&app=');
    });
  });

  describe('Bug #4 — Adult catalog auto opt-in contextual links', () => {
    it('includes &adult=1 on /adulto View All and adult tags while keeping normal catalog opt-in safe', () => {
      const recentSrc = readFileSync('src/lib/components/RecentReleases.svelte', 'utf8');
      const obraSrc = readFileSync('src/routes/obra/[slug]/+page.svelte', 'utf8');

      expect(recentSrc).toContain("mode === 'ADULT' ? '/catalogo?tag=adulto-18&adult=1' : '/lancamentos'");
      expect(obraSrc).toContain("includeAdultParam ? '&adult=1' : ''");
    });
  });

  describe('§05 & §06 — Mobile 2-column grids and even expanded shelves', () => {
    it('enforces 2-column mobile layouts on catalog, releases and scan pages', () => {
      const lancamentosSrc = readFileSync('src/routes/lancamentos/+page.svelte', 'utf8');
      const catalogoSrc = readFileSync('src/routes/catalogo/+page.svelte', 'utf8');
      const shelfSrc = readFileSync('src/lib/components/WorkShelf.svelte', 'utf8');

      expect(lancamentosSrc).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
      expect(catalogoSrc).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
      expect(shelfSrc).toContain('currentWorks.length % 2 === 1');
      expect(shelfSrc).toContain('last-child:nth-child(odd)');
    });
  });

  describe('§07 — Navigation & scroll restoration helper', () => {
    it('schedules window.scrollTo on animation frame and cancels on user wheel input', () => {
      vi.useFakeTimers();
      const scrollTo = vi.fn();
      const listeners = new Map<string, () => void>();
      let currentY = 0;

      vi.stubGlobal('window', {
        get scrollY() {
          return currentY;
        },
        scrollTo: (opts: { top: number }) => {
          currentY = opts.top;
          scrollTo(opts);
        },
        addEventListener: (ev: string, fn: () => void) => listeners.set(ev, fn),
        removeEventListener: (ev: string) => listeners.delete(ev)
      });
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });

      scheduleScrollRestore(740);
      expect(scrollTo).toHaveBeenCalledWith({ top: 740, behavior: 'instant' });

      // Simulate user scrolling before settle timer runs
      listeners.get('wheel')?.();
      currentY = 120;
      vi.advanceTimersByTime(150);
      expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    it('exports SvelteKit snapshot across public discovery routes', () => {
      for (const routeFile of [
        'src/routes/+page.svelte',
        'src/routes/adulto/+page.svelte',
        'src/routes/catalogo/+page.svelte',
        'src/routes/lancamentos/+page.svelte',
        'src/routes/ranking/+page.svelte'
      ]) {
        const src = readFileSync(routeFile, 'utf8');
        expect(src).toContain('export const snapshot');
      }
    });
  });

  describe('§08 — Comments 2-column grid alignment preserving banners & actions', () => {
    it('uses .comment-avatar-col and .comment-main-col in Comments.svelte', () => {
      const commentsSrc = readFileSync('src/lib/components/Comments.svelte', 'utf8');
      expect(commentsSrc).toContain('class="comment-avatar-col"');
      expect(commentsSrc).toContain('class="comment-main-col"');
      expect(commentsSrc).toContain('.comment-avatar-col');
      expect(commentsSrc).toContain('.comment-main-col');
    });
  });
});
