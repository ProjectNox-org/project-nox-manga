import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { GAPS_RECOVERED_SQL, GAPS_SUMMARY_SQL, GAPS_WORK_SQL } from '$lib/server/importer-gaps-sql';
import { filterGapWorks, GAP_FILTERS, imageHeadKind, type GapFilter } from '$lib/importer-gaps';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const store = new Map();
const flights = new Map();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 25;
// shortcut: 120 pages per call keeps /media's Telegram subrequests under the Worker per-invocation limit; the client
// asks for the next batch (`proximo`) until done.
const IMAGE_BATCH = 120;

// B-098: open every page of the work's published chapters the way the reader does (/media/{id}, same session) and
// report the ones that do not answer with image bytes
async function checkImages(fetch: typeof globalThis.fetch, workId: string, from: number, env: any) {
  const { rows } = await executeYugabyteSql(
    `SELECT c.id AS chapter_id, c.display_number, p.position, p.media_id
       FROM public.chapters c JOIN public.pages p ON p.chapter_id = c.id
      WHERE c.work_id = $1::uuid AND c.published_at IS NOT NULL
      ORDER BY c.chapter_order_key, p.position`,
    [workId],
    env
  );
  const batch = rows.slice(from, from + IMAGE_BATCH);
  const quebradas: any[] = [];
  let next = 0;
  const worker = async () => {
    while (next < batch.length) {
      const pg = batch[next++];
      let motivo = '';
      try {
        const res = await fetch(`/media/${pg.media_id}`, { headers: { range: 'bytes=0-31' }, signal: AbortSignal.timeout(10_000) });
        if (res.status !== 200 && res.status !== 206) {
          motivo = `HTTP ${res.status}`;
          await res.body?.cancel().catch(() => {});
        } else if (!imageHeadKind(new Uint8Array(await res.arrayBuffer()).subarray(0, 32))) motivo = 'não é uma imagem válida';
      } catch {
        motivo = 'sem resposta';
      }
      if (motivo) quebradas.push({ chapter_id: pg.chapter_id, display_number: pg.display_number, position: pg.position, media_id: pg.media_id, motivo });
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  const done = from + batch.length;
  return { total: rows.length, desde: from, verificadas: batch.length, proximo: done < rows.length ? done : null, quebradas };
}

// shortcut: one full scan of chapters, pages and the 1.5 M source rows (~4.6 s on prod, 2026-12-04, under the 8 s query
// timeout), shared by every viewer for 5 min; move to an Importer-written summary table if it nears 8 s.
async function summary(env: any, fresh: boolean) {
  if (fresh) store.delete('gaps');
  return withSingleFlightCache(store, flights, 'gaps', 5 * 60_000, async () => {
    const { rows } = await executeYugabyteSql(GAPS_SUMMARY_SQL, [null], env);
    return { computedAt: new Date().toISOString(), works: rows };
  });
}

export const GET = async ({ url, locals, platform, fetch }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso às lacunas do Importer.' }, { status: 403 });
  }
  const env = platform?.env;
  try {
    const workId = url?.searchParams.get('work');
    if (workId) {
      if (!UUID_RE.test(workId)) return json({ error: 'Obra inválida.' }, { status: 400 });
      if (url.searchParams.get('imagens') === '1') {
        const from = Math.max(0, Number.parseInt(url.searchParams.get('desde') || '0', 10) || 0);
        return json(await checkImages(fetch, workId, from, env));
      }
      const [{ rows: [work] }, { rows: chapters }, { rows: recovered }] = await Promise.all([
        executeYugabyteSql(`SELECT id, title, slug FROM public.works WHERE id = $1::uuid`, [workId], env),
        executeYugabyteSql(GAPS_WORK_SQL, [workId], env),
        executeYugabyteSql(GAPS_RECOVERED_SQL, [workId], env),
      ]);
      if (!work) return json({ error: 'Obra não encontrada.' }, { status: 404 });
      return json({ work, chapters, recovered, checkedAt: new Date().toISOString() });
    }
    const filter = (GAP_FILTERS as readonly string[]).includes(url?.searchParams.get('filtro')) ? (url.searchParams.get('filtro') as GapFilter) : 'lacunas';
    const q = (url?.searchParams.get('q') || '').trim().slice(0, 120);
    const page = Math.max(1, Number.parseInt(url?.searchParams.get('pagina') || '1', 10) || 1);
    const data = await summary(env, url?.searchParams.get('fresh') === '1');
    const all = data.works;
    const withGaps = all.filter((w: any) => w.gaps > 0);
    const list = filterGapWorks(all, filter, q);
    return json({
      computedAt: data.computedAt,
      analyzed: all.length,
      healthy: all.length - withGaps.length,
      worksWithGaps: withGaps.length,
      totalGaps: withGaps.reduce((n: number, w: any) => n + w.gaps, 0),
      totalBlocked: all.reduce((n: number, w: any) => n + w.blocked, 0),
      totalReconciling: all.reduce((n: number, w: any) => n + w.reconciling, 0),
      worksReconciling: all.filter((w: any) => w.reconciling > 0).length,
      worksBlocked: all.filter((w: any) => w.blocked > 0).length,
      specials: all.reduce((n: number, w: any) => n + w.specials, 0),
      filter,
      q,
      page,
      pages: Math.max(1, Math.ceil(list.length / PAGE)),
      matching: list.length,
      works: list.slice((page - 1) * PAGE, page * PAGE),
    });
  } catch (err: any) {
    console.error('[IMPORTER_GAPS_FAIL]', err?.message || err);
    return json({ error: 'Falha ao calcular lacunas' }, { status: 500 });
  }
};
