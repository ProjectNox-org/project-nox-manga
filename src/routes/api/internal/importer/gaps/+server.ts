import { json } from '@sveltejs/kit';
import { executeYugabyteSql } from '$lib/server/yugabyte';
import { withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import { GAPS_RECOVERED_SQL, GAPS_SUMMARY_SQL, GAPS_WORK_SQL } from '$lib/server/importer-gaps-sql';
import { filterGapWorks, GAP_FILTERS, type GapFilter } from '$lib/importer-gaps';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const store = new Map();
const flights = new Map();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 25;

// shortcut: one full scan of chapters, pages and the 1.5 M source rows (~4.6 s on prod, 2026-12-04, under the 8 s query
// timeout), shared by every viewer for 5 min; move to an Importer-written summary table if it nears 8 s.
async function summary(env: any, fresh: boolean) {
  if (fresh) store.delete('gaps');
  return withSingleFlightCache(store, flights, 'gaps', 5 * 60_000, async () => {
    const { rows } = await executeYugabyteSql(GAPS_SUMMARY_SQL, [null], env);
    return { computedAt: new Date().toISOString(), works: rows };
  });
}

export const GET = async ({ url, locals, platform }: any) => {
  if (!locals.user || !ALLOWED.includes(locals.role || '')) {
    return json({ error: 'Seu cargo não tem acesso às lacunas do Importer.' }, { status: 403 });
  }
  const env = platform?.env;
  try {
    const workId = url?.searchParams.get('work');
    if (workId) {
      if (!UUID_RE.test(workId)) return json({ error: 'Obra inválida.' }, { status: 400 });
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
