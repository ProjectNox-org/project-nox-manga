import { preloadData } from '$app/navigation';
import { getAdaptiveBudget } from '$lib/perf-tier';
import { computeClientReaderVariantWidth, getMeasuredKbps } from '$lib/reader-media';
import { loadReaderSettings } from '$lib/reader-settings';

const prewarmedChapters = new Set<string>();
const MAX_PREWARMED_CHAPTERS = 80;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleChapterPrewarm(chapterId?: string | null, href?: string | null): void {
  if (typeof window === 'undefined' || !chapterId || !href) return;
  if (prewarmedChapters.has(chapterId)) return;

  const budget = getAdaptiveBudget();
  if (budget.saveData || budget.isUltraSlowNetwork) return;

  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }

  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    if (prewarmedChapters.has(chapterId)) return;
    if (prewarmedChapters.size >= MAX_PREWARMED_CHAPTERS) {
      const oldest = prewarmedChapters.values().next().value;
      if (oldest) prewarmedChapters.delete(oldest);
    }
    prewarmedChapters.add(chapterId);

    void preloadData(href).catch(() => {});

    const settings = loadReaderSettings();
    const w = computeClientReaderVariantWidth({
      imageQuality: settings.imageQuality,
      perfBudget: budget,
      measuredKbps: getMeasuredKbps(),
      viewportWidth: window.innerWidth || 1024
    });
    const warmApi = `/api/chapters/${encodeURIComponent(chapterId)}/pages?warmOnly=1${w > 0 ? `&w=${w}` : ''}`;
    void fetch(warmApi, {
      credentials: 'same-origin',
      priority: 'low' as any
    }).catch(() => {});
  }, 100);
}
