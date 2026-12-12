import { json } from '@sveltejs/kit';
import { verifyMihonAuth, matchesETag } from '$lib/server/mihon';
import { fetchFullWorkPageFromPostgres, executePostgresSql } from '$lib/server/postgres';
import { isAdultWork } from '$lib/adult-classification';

type WorkV1Bundle = {
  work: any;
  chapters: any[];
  tags: any[];
  scanNamesByChapter: Record<string, string[]>;
  workScanNames: string[];
  etag: string;
};

const WORK_V1_TTL_MS = 120_000;
const workV1Cache = new Map<string, { ts: number; data: WorkV1Bundle }>();
const workV1InFlight = new Map<string, Promise<WorkV1Bundle | null>>();

async function loadWorkV1(slug: string, platformEnv?: any): Promise<WorkV1Bundle | null> {
  const bundle = await fetchFullWorkPageFromPostgres(slug, undefined, undefined, false, platformEnv);
  if (!bundle || !bundle.work || !bundle.work.published) return null;

  const { work, chapters, tags } = bundle;

  // Single batched CTE/query for scan names across work_scans & chapter_scans
  const scanRes = await executePostgresSql<{ chapter_id: string | null; scan_name: string }>(
    `SELECT NULL::uuid AS chapter_id, s.name AS scan_name
     FROM public.work_scans ws
     JOIN public.scans s ON s.id = ws.scan_id
     WHERE ws.work_id = $1::uuid AND s.status = 'ACTIVE'
     UNION ALL
     SELECT cs.chapter_id, s.name AS scan_name
     FROM public.chapter_scans cs
     JOIN public.chapters c ON c.id = cs.chapter_id
     JOIN public.scans s ON s.id = cs.scan_id
     WHERE c.work_id = $1::uuid AND s.status = 'ACTIVE';`,
    [work.id],
    platformEnv
  ).catch(() => ({ rows: [] as Array<{ chapter_id: string | null; scan_name: string }> }));

  const workScanNames: string[] = [];
  const scanNamesByChapter: Record<string, string[]> = {};
  for (const r of scanRes.rows || []) {
    if (!r.scan_name) continue;
    if (!r.chapter_id) {
      if (!workScanNames.includes(r.scan_name)) workScanNames.push(r.scan_name);
    } else {
      if (!scanNamesByChapter[r.chapter_id]) scanNamesByChapter[r.chapter_id] = [];
      if (!scanNamesByChapter[r.chapter_id].includes(r.scan_name)) {
        scanNamesByChapter[r.chapter_id].push(r.scan_name);
      }
    }
  }

  const latestTs = (chapters || []).reduce(
    (max: number, c: any) => Math.max(max, new Date(c.updated_at || c.published_at || c.created_at || 0).getTime()),
    0
  );
  const etag = `"v1-${work.id}-${work.updated_at || ''}-${chapters?.length || 0}-${latestTs}"`;
  return { work, chapters: chapters || [], tags: tags || [], scanNamesByChapter, workScanNames, etag };
}

export const GET = async ({ params, request, url, platform }: any) => {
  const { slug } = params;
  const auth = await verifyMihonAuth(request, platform?.env);
  const allowAdult = auth.authenticated && auth.ageStatus === 'ADULT';

  let bundle: WorkV1Bundle | null;
  const cached = workV1Cache.get(slug);
  if (cached && Date.now() - cached.ts < WORK_V1_TTL_MS) {
    bundle = cached.data;
  } else {
    let pending = workV1InFlight.get(slug);
    if (!pending) {
      pending = loadWorkV1(slug, platform?.env).finally(() => workV1InFlight.delete(slug));
      workV1InFlight.set(slug, pending);
    }
    bundle = await pending;
    if (bundle) {
      if (workV1Cache.size >= 150) {
        const first = workV1Cache.keys().next().value;
        if (first) workV1Cache.delete(first);
      }
      workV1Cache.set(slug, { ts: Date.now(), data: bundle });
    }
  }

  if (!bundle) {
    return json({ error: 'Obra não encontrada.' }, { status: 404 });
  }

  const { work, chapters, tags, scanNamesByChapter, workScanNames, etag } = bundle;
  const adultWork = isAdultWork({ ...work, tags });
  if (adultWork && !allowAdult) {
    return json(
      { error: 'Conteúdo adulto (+18). Requer conta autenticada maior de idade.' },
      { status: 403, headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } }
    );
  }

  const cacheControl = adultWork
    ? 'private, no-cache, no-store, must-revalidate'
    : 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';

  if (matchesETag(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        'Cache-Control': cacheControl,
        ETag: etag,
        ...(adultWork ? { Vary: 'Authorization' } : {})
      }
    });
  }

  const mediaBaseUrl = (platform?.env?.MEDIA_CDN_URL || '').replace(/\/+$/, '') || url.origin;
  // Mihon expects chapters newest-first (descending reading order)
  const descChapters = [...chapters].sort((a: any, b: any) => {
    const orderA = a.chapter_order_key || '';
    const orderB = b.chapter_order_key || '';
    if (orderA !== orderB) return orderB.localeCompare(orderA);
    const keyA = a.canonical_chapter_key || '';
    const keyB = b.canonical_chapter_key || '';
    return keyB.localeCompare(keyA);
  });

  return json(
    {
      ok: true,
      id: work.id,
      slug: work.slug,
      title: work.title,
      alternative_titles: work.aliases || [],
      kind: work.kind,
      status: work.status,
      year: work.year ?? null,
      age_rating: work.age_rating ?? null,
      content_rating: work.content_rating || 'GENERAL',
      is_adult: adultWork,
      synopsis: work.synopsis || work.description || null,
      author: work.author || null,
      artist: work.artist || null,
      cover_url: work.cover_id ? `${mediaBaseUrl}/media/${work.cover_id}` : null,
      updated_at: work.updated_at,
      genres: tags.map((t: any) => t.name).filter(Boolean),
      tags: tags.map((t: any) => ({ name: t.name, slug: t.slug, kind: t.kind })),
      chapters: descChapters.map((ch: any) => {
        const chScans = scanNamesByChapter[ch.id];
        const scanNames = chScans && chScans.length > 0 ? chScans : workScanNames;
        return {
          id: ch.id,
          number: ch.number,
          display_number: ch.display_number || String(ch.number ?? 'Especial'),
          canonical_chapter_key: ch.canonical_chapter_key,
          chapter_order_key: ch.chapter_order_key,
          chapter_kind: ch.chapter_kind,
          edition: ch.edition,
          language: ch.language,
          title: ch.title,
          scan_names: scanNames,
          published_at: ch.published_at
        };
      })
    },
    {
      headers: {
        'Cache-Control': cacheControl,
        ETag: etag,
        ...(adultWork ? { Vary: 'Authorization' } : {})
      }
    }
  );
};
