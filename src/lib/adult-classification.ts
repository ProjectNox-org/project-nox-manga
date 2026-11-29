export type HomeMode = 'NORMAL' | 'ADULT';
export type WorkAudience = 'NORMAL' | 'ADULT' | 'AMBIGUOUS';

export const ADULT_TAG_SLUGS = [
  'adulto',
  'adulto-18',
  '18',
  'plus-18',
  '18-plus',
  'mais-18',
  'adult',
  'hentai',
  'manga-hentai',
  'comics-hentai',
  'pornhwa',
  'nsfw',
  'smut',
  'erotica',
  'erotico',
  'futanari',
  'incesto',
  'incest',
  'creampie',
  'gozar-dentro-creampie',
  'ahegao',
  'bdsm',
  'netorare',
  'sex-toys',
  'violencia-sexual',
  'sem-censura',
  'com-censura',
  'orgia',
  'orgy',
  'gangbang',
  'mindbreak',
  'loli',
  'lolicon',
  'shotacon',
  'shota',
  'pedofilia',
  'doujinshi-18',
  'conteudo-adulto',
  'sexo-explicito',
  'pornografia',
  'pornografico',
  'porno',
  'explicit',
  'explicito'
] as const;

export const ADULT_TAG_EXACT_NAMES = [
  'adulto',
  'adulto (+18)',
  'adult',
  'pornhwa',
  'manga hentai',
  'comics hentai',
  'ahegao',
  'netorare',
  'bdsm',
  'futanari',
  'gozar dentro (creampie)',
  'creampie',
  'incesto',
  'incest',
  'sex toys',
  'violência sexual',
  'violencia sexual',
  'sem censura',
  'com censura',
  'smut',
  'erotica',
  'erótico',
  'erotico',
  'pornográfico',
  'pornografico',
  'conteúdo adulto',
  'conteudo adulto',
  'sexo explícito',
  'sexo explicito'
] as const;

const ADULT_TAG_SLUG_SET = new Set<string>(ADULT_TAG_SLUGS);
const ADULT_TAG_EXACT_NAME_SET = new Set<string>(ADULT_TAG_EXACT_NAMES);
const ADULT_CONTENT_RATINGS = new Set<string>([
  'ADULT_18',
  'ADULT',
  '+18',
  '18+',
  'NSFW',
  'HENTAI',
  'EXPLICIT',
  'R18',
  'MATURE_18'
]);

export function normalizeHomeMode(raw: unknown): HomeMode {
  const val = String(raw ?? '').trim().toUpperCase();
  if (val === 'ADULT' || val === 'ADULTO') return 'ADULT';
  return 'NORMAL';
}

export function parseOptionalHomeMode(raw: unknown): HomeMode | null {
  const val = String(raw ?? '').trim().toUpperCase();
  if (!val) return null;
  if (val === 'ADULT' || val === 'ADULTO') return 'ADULT';
  if (val === 'NORMAL' || val === 'GENERAL' || val === 'INICIO') return 'NORMAL';
  return null;
}

export function isAdultTag(tag: { slug?: string | null; name?: string | null } | string | null | undefined): boolean {
  if (!tag) return false;
  if (typeof tag === 'string') {
    const trimmed = tag.trim().toLowerCase();
    if (!trimmed) return false;
    return (
      ADULT_TAG_SLUG_SET.has(trimmed) ||
      ADULT_TAG_EXACT_NAME_SET.has(trimmed) ||
      trimmed.includes('+18') ||
      trimmed.includes('18+') ||
      trimmed.includes('hentai') ||
      trimmed.includes('nsfw')
    );
  }
  const slug = String(tag.slug ?? '').trim().toLowerCase();
  if (slug && ADULT_TAG_SLUG_SET.has(slug)) return true;

  const name = String(tag.name ?? '').trim().toLowerCase();
  if (!name) return false;
  return (
    name.includes('+18') ||
    name.includes('18+') ||
    name.includes('hentai') ||
    name.includes('nsfw') ||
    ADULT_TAG_EXACT_NAME_SET.has(name)
  );
}

function parseAgeRating(raw: unknown): { present: boolean; value: number | null } {
  if (raw === undefined || raw === null || raw === '') {
    return { present: false, value: null };
  }
  if (typeof raw === 'number') {
    return { present: true, value: Number.isFinite(raw) ? Math.trunc(raw) : null };
  }
  const str = String(raw).trim();
  if (!str) return { present: false, value: null };
  if (/^\+?18\+?$/.test(str)) return { present: true, value: 18 };
  if (/^-?\d+$/.test(str)) {
    const parsed = Number.parseInt(str, 10);
    return { present: true, value: Number.isFinite(parsed) ? parsed : null };
  }
  return { present: true, value: null };
}

function hasAnyAdultTag(work: Record<string, any>): boolean {
  if (Array.isArray(work.tags)) {
    for (const tag of work.tags) {
      if (isAdultTag(tag)) return true;
    }
  }
  const slugs = Array.isArray(work.tag_slugs) ? work.tag_slugs : [];
  const names = Array.isArray(work.tag_names) ? work.tag_names : [];
  const len = Math.max(slugs.length, names.length);
  for (let i = 0; i < len; i++) {
    if (isAdultTag({ slug: slugs[i] ?? null, name: names[i] ?? null })) {
      return true;
    }
  }
  return false;
}

/**
 * Classifica uma obra em NORMAL, ADULT ou AMBIGUOUS.
 * Sinais adultos explícitos vencem conflitos entre campos.
 * Campos ausentes ou corrompidos sem sinal adulto recebem AMBIGUOUS (não vazam na Home normal).
 */
export function classifyWorkAudience(work: Record<string, any> | null | undefined): WorkAudience {
  if (!work || typeof work !== 'object') return 'AMBIGUOUS';

  if (work.is_adult === true || work.isAdult === true || work.work_is_adult === true) {
    return 'ADULT';
  }

  const rating = String(
    work.content_rating ?? work.contentRating ?? work.work_content_rating ?? ''
  )
    .trim()
    .toUpperCase();

  const { present: hasAge, value: parsedAge } = parseAgeRating(
    work.age_rating ?? work.ageRating ?? work.work_age_rating
  );

  if (ADULT_CONTENT_RATINGS.has(rating)) return 'ADULT';
  if (parsedAge !== null && parsedAge >= 18) return 'ADULT';
  if (hasAnyAdultTag(work)) return 'ADULT';

  if (rating && rating !== 'GENERAL') return 'AMBIGUOUS';
  if (hasAge && (parsedAge === null || parsedAge < 0)) return 'AMBIGUOUS';

  if (rating === 'GENERAL' && (parsedAge === null || parsedAge < 18)) {
    return 'NORMAL';
  }
  if (!rating && parsedAge !== null && parsedAge >= 0 && parsedAge < 18) {
    return 'NORMAL';
  }

  return 'AMBIGUOUS';
}

export function isAdultWork(work: Record<string, any> | null | undefined): boolean {
  return classifyWorkAudience(work) === 'ADULT';
}

export function isStrictlyNormalWork(work: Record<string, any> | null | undefined): boolean {
  return classifyWorkAudience(work) === 'NORMAL';
}
