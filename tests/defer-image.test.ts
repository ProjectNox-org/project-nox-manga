import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferImage } from '../src/lib/actions/defer-image';

class FakeObserver {
  static instances: FakeObserver[] = [];
  observed = new Set<Element>();
  disconnect = vi.fn();
  constructor(private callback: IntersectionObserverCallback, public options: IntersectionObserverInit) {
    FakeObserver.instances.push(this);
  }
  observe = (node: Element) => { this.observed.add(node); };
  unobserve = (node: Element) => { this.observed.delete(node); };
  trigger(node: Element, isIntersecting = true) {
    this.callback([{ target: node, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

function image() {
  return { src: '', dataset: {}, getAttribute(this: { src: string }) { return this.src || null; } } as unknown as HTMLImageElement;
}

describe('deferred cover loading', () => {
  afterEach(() => { vi.unstubAllGlobals(); FakeObserver.instances = []; });

  it('shares observers by margin, loads only visible covers and cleans them up', () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const images = Array.from({ length: 100 }, image);
    const actions = images.map((node, i) => deferImage(node, { src: `/cover/${i}`, rootMargin: i < 50 ? '500px 0px' : '0px 450px' }));
    expect(FakeObserver.instances).toHaveLength(2);
    const [vertical, horizontal] = FakeObserver.instances;
    expect(vertical.observed.size).toBe(50);
    expect(horizontal.observed.size).toBe(50);
    vertical.trigger(images[0], false);
    expect(images[0].dataset.deferred).toBe('true');
    expect(images[0].src.startsWith('data:image/svg+xml')).toBe(true);
    vertical.trigger(images[0]);
    expect(images[0].src).toBe('/cover/0');
    expect(images[0].dataset.deferred).toBeUndefined();
    expect(images[1].src.startsWith('data:image/svg+xml')).toBe(true);
    actions.forEach((action) => action.destroy());
    expect(vertical.observed.size).toBe(0);
    expect(horizontal.observed.size).toBe(0);
    expect(vertical.disconnect).toHaveBeenCalledOnce();
    expect(horizontal.disconnect).toHaveBeenCalledOnce();
  });

  it('moves a pending image to a new margin and loads its latest URL', () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const node = image();
    const action = deferImage(node, { src: '/old' });
    const first = FakeObserver.instances[0];
    action.update({ src: '/new', rootMargin: '10px' });
    expect(first.observed.size).toBe(0);
    FakeObserver.instances[1].trigger(node);
    expect(node.src).toBe('/new');
    action.destroy();
  });

  it('loads immediately when IntersectionObserver is unavailable', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const node = image();
    const action = deferImage(node, { src: '/cover' });
    expect(node.src).toBe('/cover');
    action.destroy();
  });

  it('updates a displayed cover when its keyed card receives a new URL', () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const node = image();
    const action = deferImage(node, { src: '/old' });
    FakeObserver.instances[0].trigger(node);
    expect(node.src).toBe('/old');
    action.update({ src: '/new' });
    expect(node.src).toBe('/new');
    expect(FakeObserver.instances).toHaveLength(1);
    action.destroy();
  });

  it('observes SSR static svg placeholder, survives reactive updates without losing src, and guards Svelte templates', () => {
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const node = {
      src: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E",
      dataset: {},
      getAttribute(this: { src: string }) { return this.src || null; }
    } as unknown as HTMLImageElement;
    const action = deferImage(node, { src: '/cover-a' });
    expect(node.dataset.deferred).toBe('true');
    expect(FakeObserver.instances[0].observed.has(node)).toBe(true);
    FakeObserver.instances[0].trigger(node);
    expect(node.src).toBe('/cover-a');
    expect(node.dataset.deferred).toBeUndefined();

    // Simulate Svelte resetting src back to placeholder during sibling prop re-render (e.g. blurNsfw toggle)
    node.src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E";
    action.update({ src: '/cover-a' });
    expect(node.src).toBe('/cover-a');
    action.destroy();

    for (const relPath of [
      '../src/lib/components/WorkShelf.svelte',
      '../src/lib/components/WorkCard.svelte',
      '../src/lib/components/RecentReleases.svelte',
      '../src/routes/lancamentos/+page.svelte'
    ]) {
      const code = readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
      expect(code).not.toMatch(/use:deferImage=\{[\s\S]{0,160}src=\{[^}]*:\s*undefined\s*\}/);
    }
  });
});
