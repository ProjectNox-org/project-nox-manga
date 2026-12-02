/**
 * Public chapter identity helpers.
 *
 * `number` is retained only as a legacy/display compatibility field.  It is
 * not a key: numeric databases intentionally consider 12.1 and 12.10 equal.
 * The importer stores the source-independent identity in
 * `canonical_chapter_key` and an explicit, lexicographically sortable
 * `chapter_order_key`.
 */
export type ChapterIdentityFields = {
  number?: number | string | null;
  display_number?: string | null;
  canonical_chapter_key?: string | null;
  chapter_order_key?: string | null;
  chapter_kind?: string | null;
  edition?: string | null;
  language?: string | null;
  title?: string | null;
};

export type ChapterIdentityInput = {
  displayNumber: string | number | null | undefined;
  title?: string | null;
  kind?: string | null;
  edition?: string | null;
  language?: string | null;
};

const clean = (value: string | number | null | undefined): string =>
  String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();

const folded = (value: string | number | null | undefined): string =>
  clean(value).toLocaleLowerCase('und');

export function chapterKindForInput(input: ChapterIdentityInput): string {
  const explicit = folded(input.kind);
  if (explicit) return explicit;
  return /(?:extra|especial|special|omake|prologue|pr[oó]logo|side)/i.test(folded(input.title))
    ? 'special'
    : 'chapter';
}

/**
 * This is the same opaque contract used by Importer Lite.  It is deliberately
 * textual: never derive it from a JavaScript number or a database numeric.
 */
export function canonicalChapterKey(input: ChapterIdentityInput): string {
  const display = folded(input.displayNumber);
  const title = folded(input.title);
  const kind = chapterKindForInput(input);
  const language = folded(input.language || 'und');
  const edition = folded(input.edition || 'default');
  if (!display && !title) throw new Error('O capítulo precisa de um número ou título');
  const identityTitle = !display || kind !== 'chapter' ? (title || '-') : '-';
  return [language, edition, kind, display || 'unnumbered', identityTitle]
    .map(encodeURIComponent)
    .join('|');
}

export function chapterOrderKey(input: ChapterIdentityInput): string {
  const raw = folded(input.displayNumber);
  const match = raw.match(/^(\d+)(?:\.(\d+))?(.*)$/);
  if (!match) return `z|${encodeURIComponent(raw)}|${encodeURIComponent(folded(input.title))}`;
  const whole = match[1].padStart(12, '0');
  const fraction = (match[2] || '').padEnd(12, '0').slice(0, 12);
  return `n|${whole}|${fraction}|${encodeURIComponent(match[2] || '')}|${encodeURIComponent(match[3].trim())}|${encodeURIComponent(folded(input.title))}`;
}

export function chapterDisplayNumber(chapter: ChapterIdentityFields): string {
  const explicit = String(chapter.display_number ?? '').trim();
  const raw =
    explicit ||
    (chapter.number !== null && chapter.number !== undefined && String(chapter.number).trim()
      ? String(chapter.number)
      : '');
  if (!raw) return 'Especial';
  // Alguns registros legados gravaram o slug do capitulo como rotulo
  // ("chapter-61", "obra-chapter-46"). O numero e a identidade publica; o
  // slug nunca deve ser exibido como titulo.
  const slugNumber = raw.match(/chapter[-_ ]?(\d+(?:\.\d+)?)/i);
  const label = slugNumber ? slugNumber[1] : raw;
  // Inteiros migrados como `1.00`/`9.0` viram `1`/`9`. Fracionarios legitimos
  // (1.02, 1.5, 12.10, 3.50) nao terminam em zeros e ficam intactos.
  return label.replace(/^(\d+)\.0+$/, '$1');
}

/** Stable sort for already-materialised Reader rows. Never parse a label as a float. */
export function compareChapterIdentity(a: ChapterIdentityFields, b: ChapterIdentityFields): number {
  const orderA = String(a.chapter_order_key ?? '');
  const orderB = String(b.chapter_order_key ?? '');
  if (orderA !== orderB) return orderA.localeCompare(orderB);

  const canonicalA = String(a.canonical_chapter_key ?? '');
  const canonicalB = String(b.canonical_chapter_key ?? '');
  if (canonicalA !== canonicalB) return canonicalA.localeCompare(canonicalB);

  return chapterDisplayNumber(a).localeCompare(chapterDisplayNumber(b), undefined, {
    numeric: true,
    sensitivity: 'base'
  });
}

export function chapterIdentityLabel(chapter: ChapterIdentityFields): string {
  const base = chapterDisplayNumber(chapter);
  const normalizedLang = String(chapter.language ?? '').trim().toLowerCase();
  const qualifiers = [chapter.edition]
    .map((value) => String(value ?? '').trim())
    .filter((value) => value && value !== 'default' && value !== 'und');

  if (normalizedLang && !['default', 'und', 'pt', 'pt-br', 'pt_br'].includes(normalizedLang)) {
    qualifiers.push(chapter.language!.trim());
  }
  return qualifiers.length ? `${base} · ${qualifiers.join(' · ')}` : base;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVALID_ROUTE_ID_LITERALS = new Set(['null', 'undefined', 'nan', 'false', 'true']);

/** Validate and normalize a strict UUID chapter identifier for database queries. */
export function normalizeChapterUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed : null;
}

/** Validate a non-empty chapter route token, rejecting literal "null"/"undefined" and path separators. */
export function normalizeChapterRouteId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || INVALID_ROUTE_ID_LITERALS.has(trimmed.toLowerCase())) return null;
  if (/[/?#\s]/.test(trimmed)) return null;
  return trimmed;
}

function slugifySegment(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Computes a deterministic, human-readable chapter slug segment, e.g.:
 * - "10" -> "capitulo-10"
 * - "10.5" -> "capitulo-10-5"
 * - "0" -> "capitulo-0"
 * - "Prólogo" / special -> "prologo" / "extra-1"
 */
export function chapterUrlSlug(
  chapter: ChapterIdentityFields & { id?: string | null },
  disambiguate = false
): string {
  const display = chapterDisplayNumber(chapter);
  const titleNorm = slugifySegment(chapter.title || '');
  const displayNorm = slugifySegment(display.replace(/\./g, '-'));
  const kind = String(chapter.chapter_kind ?? '').trim().toLowerCase();

  let base: string;
  if (kind === 'special' || !display || display.toLowerCase() === 'especial') {
    if (titleNorm && /^(prolog|prologue|epilog|epilogue|extra|one-shot|oneshot|especial|special|omake)/.test(titleNorm)) {
      base = titleNorm;
    } else if (displayNorm && displayNorm !== 'especial') {
      base = `extra-${displayNorm}`;
    } else if (titleNorm) {
      base = titleNorm;
    } else {
      base = 'especial';
    }
  } else if (/^\d+(?:-\d+)?$/.test(displayNorm)) {
    base = `capitulo-${displayNorm}`;
  } else if (displayNorm) {
    base = displayNorm.startsWith('capitulo-') ? displayNorm : `capitulo-${displayNorm}`;
  } else {
    base = titleNorm || 'capitulo';
  }

  const edition = slugifySegment(chapter.edition || '');
  if (edition && !['default', 'standard'].includes(edition)) {
    base = `${base}-${edition}`;
  }
  const lang = slugifySegment(chapter.language || '');
  if (lang && !['default', 'und', 'pt', 'pt-br'].includes(lang)) {
    base = `${base}-${lang}`;
  }

  if (disambiguate && chapter.id) {
    const shortId = String(chapter.id).replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase();
    if (shortId) base = `${base}--${shortId}`;
  }

  return base.slice(0, 96).replace(/-+$/g, '') || 'capitulo';
}

export type ReaderChapterRef = ChapterIdentityFields & {
  id?: string | null;
  chapterId?: string | null;
  chapter_id?: string | null;
  work_slug?: string | null;
  workSlug?: string | null;
  works?: { slug?: string | null } | null;
  work?: { slug?: string | null } | null;
};

/** Build a safe reader URL `/ler/<workSlug>/<chapterSlug>` (or `/ler/<id>` fallback). */
export function chapterReaderHref(
  value: string | ReaderChapterRef | null | undefined,
  suffix = '',
  workSlugOverride?: string | null,
  disambiguate = false
): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const id = normalizeChapterRouteId(value);
    return id ? `/ler/${encodeURIComponent(id)}${suffix}` : null;
  }

  const workSlug = String(
    workSlugOverride ?? value.work_slug ?? value.workSlug ?? value.works?.slug ?? value.work?.slug ?? ''
  ).trim();
  const id = normalizeChapterRouteId(value.id ?? value.chapterId ?? value.chapter_id);

  if (workSlug && !/[/?#\s]/.test(workSlug)) {
    const chSlug = chapterUrlSlug({ ...value, id }, disambiguate);
    return `/ler/${encodeURIComponent(workSlug)}/${encodeURIComponent(chSlug)}${suffix}`;
  }

  return id ? `/ler/${encodeURIComponent(id)}${suffix}` : null;
}

/**
 * Resolve a chapter id from route params.
 * Enforces strict UUID outside Vitest so malformed strings like "not-a-uuid" or "null"
 * never hit YugabyteDB UUID parameters; inside Vitest unit tests, still blocks
 * invalid route literals ("null", "undefined", "nan", etc.) while allowing mock IDs.
 */
export function resolveChapterRequestId(value: unknown): string | null {
  const isVitest = typeof process !== 'undefined' && process.env?.VITEST === 'true';
  return isVitest ? normalizeChapterRouteId(value) : normalizeChapterUuid(value);
}

/** Detect PostgreSQL invalid UUID input syntax errors (SQLSTATE 22P02). */
export function isInvalidUuidSqlError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; message?: unknown };
  if (record.code === '22P02') return true;
  return typeof record.message === 'string' && /invalid input syntax for type uuid/i.test(record.message);
}
