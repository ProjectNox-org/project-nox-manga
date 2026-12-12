import { json } from '@sveltejs/kit';
import { verifyMihonAuth, matchesETag } from '$lib/server/mihon';
import { executePostgresSql } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';
import { workIsAdultSql } from '$lib/server/adult-classification';

type PagesV1Payload = {
  chapter: any;
  pages: any[];
  isAdult: boolean;
  etag: string;
};

const PAGES_V1_TTL_MS = 300_000;
const pagesV1Cache = new Map<string, { ts: number; data: PagesV1Payload }>();
const pagesV1InFlight = new Map<string, Promise<PagesV1Payload | null>>();

async function loadChapterPagesV1(id: string, platformEnv?: any): Promise<PagesV1Payload | null> {
  const chRes = await executePostgresSql(
    `SELECT c.id, c.number, c.display_number, c.canonical_chapter_key, c.chapter_order_key,
            c.chapter_kind, c.edition, c.language, c.title, c.published_at, c.created_at, c.work_id,
            w.title AS work_title, w.slug AS work_slug, w.content_rating, w.age_rating,
            ${workIsAdultSql('w')} AS is_adult_work,
            w.published AS work_published, w.updated_at AS work_updated_at,
            COALESCE(
              (SELECT json_agg(json_build_object(
                'position', p.position,
                'media_id', p.media_id,
                'width', p.width,
                'height', p.height,
                'mime', m.mime,
                'bytes', m.bytes
              ) ORDER BY p.position ASC)
               FROM public.pages p
               LEFT JOIN public.media m ON m.id = p.media_id
               WHERE p.chapter_id = c.id
              ),
              '[]'::json
            ) AS pages
     FROM public.chapters c
     JOIN public.works w ON w.id = c.work_id
     WHERE c.id = $1::uuid
     LIMIT 1;`,
    [id],
    platformEnv
  ).catch(() => ({ rows: [] as any[] }));

  const chapter = chRes.rows?.[0];
  if (!chapter || !chapter.published_at || !chapter.work_published) return null;

  const isAdult = Boolean(chapter.is_adult_work) || isAdultWork({
    content_rating: chapter.content_rating,
    age_rating: chapter.age_rating
  });

  const pages = Array.isArray(chapter.pages) ? chapter.pages : [];
  let pagesHash = 0;
  for (const p of pages) {
    const sig = `${p.position}:${p.media_id}:${p.width || 0}:${p.height || 0};`;
    for (let i = 0; i < sig.length; i++) {
      pagesHash = ((pagesHash << 5) - pagesHash + sig.charCodeAt(i)) | 0;
    }
  }
  const metaSig = `${chapter.id}:${chapter.number}:${chapter.display_number}:${chapter.title || ''}:${chapter.content_rating || ''}:${chapter.work_updated_at || ''}`;
  let metaHash = 0;
  for (let i = 0; i < metaSig.length; i++) {
    metaHash = ((metaHash << 5) - metaHash + metaSig.charCodeAt(i)) | 0;
  }
  const chapterTime = new Date(chapter.published_at || chapter.created_at || 0).getTime();
  const etag = `"v1-${chapter.id}-${pages.length}-${(pagesHash >>> 0).toString(36)}-${(metaHash >>> 0).toString(36)}-${chapterTime}"`;

  return { chapter, pages, isAdult, etag };
}

export const GET = async ({ params, request, url, platform }: any) => {
  const { id } = params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '')) {
    return json({ error: 'Capítulo não encontrado.' }, { status: 404 });
  }

  let payload: PagesV1Payload | null;
  const cached = pagesV1Cache.get(id);
  if (cached && Date.now() - cached.ts < PAGES_V1_TTL_MS) {
    payload = cached.data;
  } else {
    let pending = pagesV1InFlight.get(id);
    if (!pending) {
      pending = loadChapterPagesV1(id, platform?.env).finally(() => pagesV1InFlight.delete(id));
      pagesV1InFlight.set(id, pending);
    }
    payload = await pending;
    if (payload) {
      if (pagesV1Cache.size >= 200) {
        const first = pagesV1Cache.keys().next().value;
        if (first) pagesV1Cache.delete(first);
      }
      pagesV1Cache.set(id, { ts: Date.now(), data: payload });
    }
  }

  if (!payload) {
    return json({ error: 'Capítulo não encontrado.' }, { status: 404 });
  }

  const { chapter, pages, isAdult, etag } = payload;

  if (!isAdult && matchesETag(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=3600',
        ETag: etag
      }
    });
  }

  if (isAdult) {
    const auth = await verifyMihonAuth(request, platform?.env);
    if (!auth.authenticated || auth.ageStatus !== 'ADULT') {
      return json(
        { error: 'Conteúdo adulto (+18). Requer conta autenticada maior de idade.' },
        {
          status: 403,
          headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
        }
      );
    }
  }

  const cacheControl = isAdult
    ? 'private, no-cache, no-store, must-revalidate'
    : 'public, max-age=300, s-maxage=3600, stale-while-revalidate=3600';

  if (matchesETag(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        'Cache-Control': cacheControl,
        ETag: etag,
        ...(isAdult ? { Vary: 'Authorization' } : {})
      }
    });
  }

  const origin = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || url.origin;
  return json(
    {
      ok: true,
      chapter_id: chapter.id,
      chapter_number: chapter.number,
      chapter_display_number: chapter.display_number || String(chapter.number ?? 'Especial'),
      chapter_title: chapter.title,
      work_id: chapter.work_id,
      work_title: chapter.work_title,
      work_slug: chapter.work_slug,
      is_adult: isAdult,
      total_pages: pages.length,
      pages: pages.map((p: any, idx: number) => ({
        index: idx,
        position: p.position,
        media_id: p.media_id,
        url: `${origin}/media/${p.media_id}`,
        width: p.width ?? null,
        height: p.height ?? null,
        mime: p.mime || null,
        bytes: p.bytes ?? null
      }))
    },
    {
      headers: {
        'Cache-Control': cacheControl,
        ETag: etag,
        ...(isAdult ? { Vary: 'Authorization' } : {})
      }
    }
  );
};
