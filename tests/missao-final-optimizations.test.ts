import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyLocalClusterInvalidation,
  broadcastClusterInvalidation,
  registerClusterInvalidator
} from '../src/lib/server/cluster-ipc';
import { GET as healthGet } from '../src/routes/api/health/+server';

describe('Missão Final Absoluta optimizations invariants', () => {
  const savedGlobalKeys = new Map<string, unknown>();

  beforeEach(() => {
    for (const k of ['__noxClusterBroadcast', '__noxHandleClusterInvalidation', '__noxClusterInvalidators']) {
      savedGlobalKeys.set(k, (globalThis as any)[k]);
    }
  });

  afterEach(() => {
    for (const [k, v] of savedGlobalKeys) {
      if (v === undefined) delete (globalThis as any)[k];
      else (globalThis as any)[k] = v;
    }
    vi.restoreAllMocks();
  });

  it('keeps gif-perf free of scroll-time img.src decode thrash while preserving offscreen pause', () => {
    const src = readFileSync('src/lib/actions/gif-perf.ts', 'utf8');
    expect(src).toContain('return forcePause || !entry.isVisible || isGloballyPaused();');
    expect(src).not.toContain('(isScrolling && pauseOnScroll)');
  });

  it('uses geometric hysteresis for ReadingProgressBar isPastPages to stop short-chapter flicker (§09.5)', () => {
    const src = readFileSync('src/lib/components/ReadingProgressBar.svelte', 'utf8');
    expect(src).toContain('cachedViewportHeight * 0.42');
    expect(src).toContain('cachedViewportHeight * 0.58');
    expect(src).not.toContain('endObs = new IntersectionObserver');
  });

  it('compacts HeroCarousel mobile actions into a grid clear of the bottom bar (§09.2)', () => {
    const src = readFileSync('src/lib/components/HeroCarousel.svelte', 'utf8');
    expect(src).toContain('grid-template-columns: 1fr 1fr;');
    expect(src).toContain('height: 224px;');
  });

  it('fans out cluster-ipc invalidations to sibling handlers without re-broadcast loops (§05)', () => {
    const calls: Array<string | undefined> = [];
    const sent: Array<{ channel: string; key?: string }> = [];
    (globalThis as any).__noxClusterBroadcast = (channel: string, key?: string) => {
      sent.push({ channel, key });
    };

    const unreg = registerClusterInvalidator('test-home', (key) => {
      calls.push(key);
      broadcastClusterInvalidation('test-home', key);
    });

    broadcastClusterInvalidation('test-home', 'NORMAL');
    expect(sent).toEqual([{ channel: 'test-home', key: 'NORMAL' }]);

    const invoked = applyLocalClusterInvalidation('test-home', 'ADULT');
    expect(invoked).toBe(1);
    expect(calls).toEqual(['ADULT']);
    // Must not echo broadcast back while applying an incoming cluster invalidation
    expect(sent).toHaveLength(1);

    unreg();
  });

  it('exposes lightweight runtime metrics on /api/health?metrics=1 without secrets (§12)', async () => {
    const res = await healthGet({
      url: new URL('https://projectnox.org/api/health?metrics=1'),
      platform: {}
    } as any);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.runtime).toBeTruthy();
    expect(body.runtime.pgPool).toMatchObject({
      max: expect.any(Number),
      totalCount: expect.any(Number),
      idleCount: expect.any(Number),
      waitingCount: expect.any(Number)
    });
    expect(body.runtime.process.rssMb).toBeGreaterThan(0);
  });

  it('guards Nginx micro-cache X-Accel-Expires strictly to anonymous 200 GET HTML without cookies (§06)', () => {
    const src = readFileSync('src/hooks.server.ts', 'utf8');
    expect(src).toContain('const canNginxMicroCache =');
    expect(src).toContain('!isPrivateArea &&');
    expect(src).toContain('!hasHomePreference &&');
    expect(src).toContain('!hasReaderPref &&');
    expect(src).toContain('!hasSetCookie &&');
    expect(src).toContain('!isAdultOrPreviewQuery &&');
    expect(src).toContain("response.headers.set('X-Accel-Expires', '0');");
  });
});
