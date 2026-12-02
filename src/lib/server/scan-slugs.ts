import { executeYugabyteSql } from './yugabyte';
import { isUuidString, normalizeScanSlug, RESERVED_SCAN_SLUGS } from '$lib/scan-url';

export interface ResolvedScanRef {
  id: string;
  slug: string;
  name?: string;
  redirectedFromHistory?: boolean;
}

/**
 * Generates a unique, non-reserved slug checking both `public.scans`
 * and `public.scan_slug_history` so historical links never collide.
 */
export async function resolveUniqueScanSlug(
  rawInput: string,
  excludeScanId: string | null,
  platformEnv?: any
): Promise<string> {
  const base = normalizeScanSlug(rawInput);

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    if (RESERVED_SCAN_SLUGS.has(candidate)) continue;

    const conflict = await executeYugabyteSql<{ exists_flag: number }>(
      `SELECT 1 AS exists_flag
       FROM public.scans
       WHERE slug = $1 AND ($2::uuid IS NULL OR id <> $2::uuid)
       UNION ALL
       SELECT 1 AS exists_flag
       FROM public.scan_slug_history
       WHERE old_slug = $1 AND ($2::uuid IS NULL OR scan_id <> $2::uuid)
       LIMIT 1`,
      [candidate, excludeScanId],
      platformEnv
    );
    if (conflict.rows.length === 0) {
      return candidate;
    }
  }

  const suffix = (excludeScanId || crypto.randomUUID()).slice(0, 8);
  return `${base}-${suffix}`;
}

export async function resolveScanBySlugOrHistory(
  slug: string,
  platformEnv?: any
): Promise<ResolvedScanRef | null> {
  const clean = slug.trim().toLowerCase();
  if (!clean) return null;

  const direct = await executeYugabyteSql<{ id: string; slug: string; name: string }>(
    `SELECT id, slug, name FROM public.scans WHERE slug = $1 LIMIT 1`,
    [clean],
    platformEnv
  );
  if (direct.rows[0]) {
    return { ...direct.rows[0], redirectedFromHistory: false };
  }

  const history = await executeYugabyteSql<{ id: string; slug: string; name: string }>(
    `SELECT s.id, s.slug, s.name
     FROM public.scan_slug_history h
     JOIN public.scans s ON s.id = h.scan_id
     WHERE h.old_slug = $1
     LIMIT 1`,
    [clean],
    platformEnv
  );
  if (history.rows[0]) {
    return { ...history.rows[0], redirectedFromHistory: true };
  }

  return null;
}

export async function resolveScanSlugById(
  scanId: string | null | undefined,
  platformEnv?: any
): Promise<{ id: string; slug: string } | null> {
  if (!isUuidString(scanId)) return null;
  const res = await executeYugabyteSql<{ id: string; slug: string }>(
    `SELECT id, slug FROM public.scans WHERE id = $1 LIMIT 1`,
    [scanId!.trim()],
    platformEnv
  );
  return res.rows[0] || null;
}

export async function recordScanSlugHistory(
  scanId: string,
  oldSlug: string | null | undefined,
  platformEnv?: any
): Promise<void> {
  const clean = oldSlug?.trim().toLowerCase();
  if (!clean) return;
  await executeYugabyteSql(
    `INSERT INTO public.scan_slug_history (scan_id, old_slug)
     VALUES ($1, $2)
     ON CONFLICT (old_slug) DO NOTHING`,
    [scanId, clean],
    platformEnv
  );
}
