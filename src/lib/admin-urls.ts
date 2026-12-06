import { chapterUrlSlug, type ChapterIdentityFields } from './chapter-identity';

export const ADMIN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const RESERVED_ADMIN_WORK_SLUGS = new Set(['nova']);
export const RESERVED_ADMIN_CHAPTER_SLUGS = new Set(['novo']);

export function isAdminUuid(value: string | null | undefined): boolean {
  return ADMIN_UUID_RE.test(String(value || '').trim());
}

export type AdminWorkRef =
  | string
  | {
      id?: string | null;
      slug?: string | null;
      work_id?: string | null;
      workId?: string | null;
      work_slug?: string | null;
      workSlug?: string | null;
      works?: { id?: string | null; slug?: string | null } | null;
    }
  | null
  | undefined;

export type AdminChapterRef = ChapterIdentityFields & {
  id?: string | null;
  chapter_id?: string | null;
  chapterId?: string | null;
  chapter_slug?: string | null;
  chapterSlug?: string | null;
};

/** Resolve canonical `/admin/obras/<slug>` (or `/admin/obras/<id>` fallback only if slug is missing). */
export function adminWorkHref(ref: AdminWorkRef, hash = ''): string {
  if (!ref) return '/admin/obras';
  const cleanHash = hash ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
  if (typeof ref === 'string') {
    const clean = ref.trim();
    return clean ? `/admin/obras/${encodeURIComponent(clean)}${cleanHash}` : '/admin/obras';
  }
  const slug = String(ref.slug ?? ref.work_slug ?? ref.workSlug ?? ref.works?.slug ?? '').trim();
  const id = String(ref.id ?? ref.work_id ?? ref.workId ?? ref.works?.id ?? '').trim();
  const segment = slug || id;
  return segment ? `/admin/obras/${encodeURIComponent(segment)}${cleanHash}` : '/admin/obras';
}

/** Build unambiguous canonical slugs for every chapter within one work (handling duplicate numbers via --<6hex>). */
export function buildChapterDisambiguationMap(
  chapters: ReadonlyArray<AdminChapterRef>,
): Map<string, { slug: string; baseSlug: string; disambiguated: boolean }> {
  const baseCounts = new Map<string, number>();
  const computed = chapters.map((ch) => {
    const id = String(ch.id ?? ch.chapter_id ?? ch.chapterId ?? '').trim();
    const base = chapterUrlSlug(ch, false);
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
    return { id, ch, base };
  });
  const out = new Map<string, { slug: string; baseSlug: string; disambiguated: boolean }>();
  for (const item of computed) {
    if (!item.id) continue;
    const disambiguated = (baseCounts.get(item.base) || 0) > 1;
    const slug = chapterUrlSlug({ ...item.ch, id: item.id }, disambiguated);
    out.set(item.id, { slug, baseSlug: item.base, disambiguated });
  }
  return out;
}

/** Resolve canonical `/admin/obras/<workSlug>/capitulos/<chapterSlug>`. */
export function adminChapterHref(
  workRef: AdminWorkRef,
  chapterRef: AdminChapterRef | string | null | undefined,
  disambiguate = false,
): string {
  const workHref = adminWorkHref(workRef);
  if (!chapterRef) return workHref;
  if (typeof chapterRef === 'string') {
    const clean = chapterRef.trim();
    return clean ? `${workHref}/capitulos/${encodeURIComponent(clean)}` : workHref;
  }
  const explicitSlug = String(chapterRef.chapterSlug ?? chapterRef.chapter_slug ?? '').trim();
  const id = String(chapterRef.id ?? chapterRef.chapter_id ?? chapterRef.chapterId ?? '').trim();
  const hasIdentity =
    chapterRef.display_number != null ||
    chapterRef.number != null ||
    chapterRef.canonical_chapter_key != null ||
    chapterRef.chapter_kind != null ||
    Boolean(chapterRef.title);
  const slug = explicitSlug || (hasIdentity ? chapterUrlSlug({ ...chapterRef, id }, disambiguate) : id);
  return slug ? `${workHref}/capitulos/${encodeURIComponent(slug)}` : workHref;
}
