const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PublishedCatalogSyncState = 'PUBLISHED' | 'MISSING_OR_UNPUBLISHED';

export interface PublishedStageItem {
  id: string;
  productionChapterId: string | null;
  targetChapterId: string | null;
  chapterNumber: number;
  chapterTitle: string;
  workId: string;
  workTitle: string;
  workSlug: string;
  workPublished: boolean;
  coverId: string | null;
  publishedAt: string;
  publishedBy: string;
  typesetVersion: number;
  conferenceConfirmedBy: string | null;
  conferenceConfirmedAt: string | null;
  isDemo: boolean;
  originType: 'PRODUCTION_PIPELINE' | 'CATALOG_DIRECT';
  catalogSyncState: PublishedCatalogSyncState;
  isAvailableInCatalog: boolean;
  publicationBlockMode: string | null;
}

export interface PublishedChapterApiError {
  status: number;
  error: string;
  message: string;
}

const BLOCKED_PUBLICATION_MODES = new Set(['DELETED_ADMIN', 'UNPUBLISHED_FOR_REVISION']);

function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    return Number.isNaN(Date.parse(value)) ? null : value;
  }
  return null;
}

function hasValidTimestamp(value: unknown): boolean {
  return toIsoTimestamp(value) !== null;
}

/**
 * Returns true only when a public catalog chapter record is genuinely published
 * (`published_at` present and not blocked by `DELETED_ADMIN` / `UNPUBLISHED_FOR_REVISION`).
 */
export function isCatalogChapterPublished(cat: any): boolean {
  if (!cat || typeof cat !== 'object') return false;
  if (!hasValidTimestamp(cat.published_at)) return false;
  const blockMode = String(cat.publication_block_mode || '').trim().toUpperCase();
  if (blockMode && BLOCKED_PUBLICATION_MODES.has(blockMode)) return false;
  return true;
}

export function resolveWorkMeta(works: any[], primaryWork: any, workId: string | null | undefined) {
  const catalogWork = works.find((w: any) => w?.id === (primaryWork?.id || workId));
  const work = primaryWork || catalogWork;
  const publishedFlag = work?.published !== undefined ? work.published : catalogWork?.published;
  return {
    work,
    workPublished: publishedFlag !== false
  };
}

/**
 * Builds deduplicated items for the Scan "Publicado" stage without synthesizing fake
 * "Publicado" entries for deleted/unpublished catalog chapters.
 */
export function buildPublishedStageItems({
  productionChapters = [],
  catalogChapters = [],
  works = [],
  chapterTimeline = [],
  workMetaResolver = resolveWorkMeta
}: {
  productionChapters?: any[];
  catalogChapters?: any[];
  works?: any[];
  chapterTimeline?: any[];
  workMetaResolver?: typeof resolveWorkMeta;
}): PublishedStageItem[] {
  const list: PublishedStageItem[] = [];
  const seenTargetIds = new Set<string>();
  const catalogById = new Map<string, any>();

  for (const cat of catalogChapters) {
    if (cat?.id) catalogById.set(String(cat.id), cat);
  }

  // 1. Production chapters marked PUBLISHED (cross-checked against public catalog status)
  for (const ch of productionChapters) {
    if (ch?.status !== 'PUBLISHED') continue;

    const rawTargetId = typeof ch.target_chapter_id === 'string' && UUID_RE.test(ch.target_chapter_id)
      ? ch.target_chapter_id
      : null;
    const liveCatalog = rawTargetId ? catalogById.get(rawTargetId) : null;
    const effectivePublishedIso = toIsoTimestamp(ch.target_published_at ?? liveCatalog?.published_at ?? null);
    const effectiveBlockMode =
      String(ch.target_publication_block || liveCatalog?.publication_block_mode || '').trim().toUpperCase() || null;
    const targetExists =
      ch.target_chapter_exists !== undefined
        ? Boolean(ch.target_chapter_exists)
        : liveCatalog
          ? true
          : !rawTargetId;

    const inCatalog =
      Boolean(rawTargetId) &&
      targetExists &&
      Boolean(effectivePublishedIso) &&
      (!effectiveBlockMode || !BLOCKED_PUBLICATION_MODES.has(effectiveBlockMode));

    const dedupKey = rawTargetId || String(ch.id);
    seenTargetIds.add(dedupKey);

    const { work, workPublished } = workMetaResolver(works, ch.work, ch.work_id);
    const pubEvent = chapterTimeline.find(
      (tl: any) =>
        tl?.production_chapter_id === ch.id &&
        (tl.event_type === 'CHAPTER_PUBLISHED' || tl.event_type === 'CHAPTER_PUBLISHED_SIMULATION')
    );
    const confState = ch.checklist_state?.editorial_conference;

    list.push({
      id: String(ch.id),
      productionChapterId: String(ch.id),
      targetChapterId: rawTargetId,
      chapterNumber: Number(ch.chapter_number),
      chapterTitle: ch.chapter_label || ch.chapter_title || '',
      workId: work?.id || ch.work_id || '',
      workTitle: work?.title || 'Obra Desconhecida',
      workSlug: work?.slug || '',
      workPublished,
      coverId: work?.cover_id || null,
      publishedAt:
        (inCatalog ? effectivePublishedIso : null) ||
        toIsoTimestamp(ch.updated_at) ||
        toIsoTimestamp(ch.created_at) ||
        new Date().toISOString(),
      publishedBy: pubEvent?.user_name || 'Equipe Editorial',
      typesetVersion: ch.publication_version || pubEvent?.details?.version || 1,
      conferenceConfirmedBy: confState?.confirmed_by_name || (confState?.confirmed_at ? 'Gerente' : null),
      conferenceConfirmedAt: confState?.confirmed_at || null,
      isDemo: false,
      originType: 'PRODUCTION_PIPELINE',
      catalogSyncState: inCatalog ? 'PUBLISHED' : 'MISSING_OR_UNPUBLISHED',
      isAvailableInCatalog: inCatalog,
      publicationBlockMode: effectiveBlockMode
    });
  }

  // 2. Direct catalog chapters (chapter_scans) only when genuinely published
  for (const cat of catalogChapters) {
    if (!cat?.id || seenTargetIds.has(String(cat.id))) continue;
    if (!isCatalogChapterPublished(cat)) continue;

    const { work, workPublished } = workMetaResolver(works, cat.works, cat.work_id);
    list.push({
      id: String(cat.id),
      productionChapterId: null,
      targetChapterId: String(cat.id),
      chapterNumber: Number(cat.number),
      chapterTitle: cat.title || '',
      workId: work?.id || cat.work_id || '',
      workTitle: work?.title || 'Obra Desconhecida',
      workSlug: work?.slug || '',
      workPublished,
      coverId: work?.cover_id || null,
      publishedAt: toIsoTimestamp(cat.published_at) || new Date().toISOString(),
      publishedBy: 'Catálogo Oficial',
      typesetVersion: 1,
      conferenceConfirmedBy: null,
      conferenceConfirmedAt: null,
      isDemo: false,
      originType: 'CATALOG_DIRECT',
      catalogSyncState: 'PUBLISHED',
      isAvailableInCatalog: true,
      publicationBlockMode: null
    });
    seenTargetIds.add(String(cat.id));
  }

  return list;
}

/**
 * Normalizes PostgreSQL RPC exceptions from `/api/scan/published-chapter` (case-insensitive)
 * into explicit HTTP errors so UI never shows false success or generic 500 on expected states.
 */
export function mapPublishedChapterApiError(
  rawMessage: unknown,
  fallbackStatus = 500
): PublishedChapterApiError {
  const upper = String(rawMessage || '').toUpperCase();

  if (upper.includes('ACTOR_REQUIRED') || upper.includes('NOT_AUTHENTICATED')) {
    return {
      status: 401,
      error: 'nao_autenticado',
      message: 'Sua sessão expirou. Faça login novamente.'
    };
  }

  if (
    upper.includes('FORBIDDEN_SCAN_SCOPE') ||
    upper.includes('NOT_AUTHORIZED') ||
    upper.includes('DELETE_FORBIDDEN') ||
    upper.includes('UNPUBLISH_FORBIDDEN')
  ) {
    return {
      status: 403,
      error: 'sem_permissao',
      message: 'Somente o Dono ou Gerente ativo da Scan (ou Admin global) pode executar esta ação.'
    };
  }

  if (upper.includes('CHAPTER_NOT_FOUND') || upper.includes('PRODUCTION_CHAPTER_NOT_FOUND')) {
    return {
      status: 404,
      error: 'capitulo_nao_encontrado',
      message: 'Capítulo não encontrado no catálogo ou na pipeline.'
    };
  }

  if (upper.includes('CHAPTER_ALREADY_DELETED')) {
    return {
      status: 409,
      error: 'capitulo_ja_excluido',
      message: 'Este capítulo já foi removido do catálogo público.'
    };
  }

  if (upper.includes('CHAPTER_NOT_PUBLISHED') || upper.includes('NOT_PUBLISHED')) {
    return {
      status: 409,
      error: 'capitulo_nao_publicado',
      message: 'Este capítulo não está publicado no catálogo público.'
    };
  }

  return {
    status: fallbackStatus >= 400 ? fallbackStatus : 500,
    error: 'falha_operacao',
    message: 'Não foi possível concluir a operação no servidor. Tente novamente.'
  };
}
