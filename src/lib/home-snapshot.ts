import { tick } from 'svelte';
import type { HomeMode } from '$lib/adult-classification';
import type { Work } from '$lib/types';

export interface ShelfSnapshot {
  isExpanded: boolean;
  hasMore: boolean;
  activePeriod: string;
  remote: { period: string; works: Work[] } | null;
  extraWorks: Work[];
  scrollLeft: number;
}

export interface HomeSnapshot {
  mode: HomeMode;
  scrollY: number;
  heroIndex: number;
  continueScrollLeft: number;
  shelves: {
    novas: ShelfSnapshot | null;
    emAlta: ShelfSnapshot | null;
  };
}

/**
 * Schedules vertical scroll restoration on the next animation frame, with one
 * post-settle correction cancelled immediately on any user input.
 */
export function scheduleScrollRestore(targetY: number): void {
  if (typeof window === 'undefined' || !(targetY > 0)) return;

  let cancelled = false;
  const cancelRestore = () => {
    cancelled = true;
    window.removeEventListener('wheel', cancelRestore);
    window.removeEventListener('touchstart', cancelRestore);
    window.removeEventListener('keydown', cancelRestore);
  };

  window.addEventListener('wheel', cancelRestore, { passive: true, once: true });
  window.addEventListener('touchstart', cancelRestore, { passive: true, once: true });
  window.addEventListener('keydown', cancelRestore, { passive: true, once: true });

  requestAnimationFrame(() => {
    if (cancelled) return;
    window.scrollTo({ top: targetY, behavior: 'instant' });
    setTimeout(() => {
      if (!cancelled && Math.abs(window.scrollY - targetY) > 12) {
        window.scrollTo({ top: targetY, behavior: 'instant' });
      }
      cancelRestore();
    }, 120);
  });
}

/**
 * Restores vertical scroll position after DOM tick & paint, with one
 * post-settle correction cancelled immediately on any user input.
 */
export async function restoreScrollPosition(targetY: number): Promise<void> {
  if (typeof window === 'undefined' || !(targetY > 0)) return;
  await tick();
  scheduleScrollRestore(targetY);
}
