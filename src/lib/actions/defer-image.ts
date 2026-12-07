type DeferredImageOptions = {
  src: string | null | undefined;
  rootMargin?: string;
};

// Valid 1x1 transparent SVG placeholder so off-screen deferred <img> elements
// never report naturalWidth === 0 while waiting for IntersectionObserver.
const DEFERRED_PLACEHOLDER_SRC =
  'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/%3E';

const isPlaceholderSrc = (v: string | null | undefined) =>
  !v || v === DEFERRED_PLACEHOLDER_SRC || v.startsWith('data:image/svg+xml,');

// A page can contain dozens of covers with the same visibility threshold.
// Share an observer for each margin instead of allocating one per image.
type ObserverGroup = {
  observer: IntersectionObserver;
  callbacks: Map<Element, () => void>;
};
const observerGroups = new Map<string, ObserverGroup>();

function observeCover(node: HTMLImageElement, margin: string, onVisible: () => void): () => void {
  let group = observerGroups.get(margin);
  if (!group) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) callbacks.get(entry.target)?.();
      }
    }, { rootMargin: margin, threshold: 0.01 });
    group = { observer, callbacks };
    observerGroups.set(margin, group);
  }
  const selected = group;
  selected.callbacks.set(node, onVisible);
  selected.observer.observe(node);
  return () => {
    selected.observer.unobserve(node);
    selected.callbacks.delete(node);
    if (selected.callbacks.size === 0 && observerGroups.get(margin) === selected) {
      selected.observer.disconnect();
      observerGroups.delete(margin);
    }
  };
}

/**
 * Native lazy loading uses a very large browser-dependent distance and was
 * starting dozens of Telegram-backed cover requests on a single view. This
 * action only assigns src near the viewport, preserving the first-view budget.
 */
export function deferImage(node: HTMLImageElement, initial: DeferredImageOptions) {
  let unobserve: (() => void) | null = null;
  let options = initial;
  const initialSrcAttr = node.getAttribute('src');
  let loaded = Boolean(initialSrcAttr && !isPlaceholderSrc(initialSrcAttr));

  const stop = () => {
    unobserve?.();
    unobserve = null;
  };

  const applyPlaceholder = () => {
    const currentAttr = node.getAttribute('src');
    if (isPlaceholderSrc(currentAttr)) {
      node.dataset.deferred = 'true';
      if (currentAttr !== DEFERRED_PLACEHOLDER_SRC) {
        node.src = DEFERRED_PLACEHOLDER_SRC;
      }
    }
  };

  const load = () => {
    if (loaded || !options.src) return;
    loaded = true;
    stop();
    delete node.dataset.deferred;
    node.src = options.src;
  };

  const observe = () => {
    stop();
    if (loaded || !options.src) return;
    if (typeof IntersectionObserver === 'undefined') {
      load();
      return;
    }
    applyPlaceholder();
    unobserve = observeCover(node, options.rootMargin || '800px 0px', load);
  };

  observe();
  return {
    update(next: DeferredImageOptions) {
      const previousSrc = options.src;
      options = next;
      if (!loaded) {
        if (!next.src) {
          stop();
          delete node.dataset.deferred;
        } else {
          observe();
        }
      } else if (next.src && (next.src !== previousSrc || isPlaceholderSrc(node.getAttribute('src')))) {
        // A keyed card can receive an updated cover after it was displayed,
        // or a reactive sibling binding update can leave a placeholder src.
        delete node.dataset.deferred;
        node.src = next.src;
      }
    },
    destroy: stop
  };
}
