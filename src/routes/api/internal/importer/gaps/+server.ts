import { json } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { withSingleFlightCache } from '$lib/server/admin-cache';
import { SITE_STAFF_ROLES } from '$lib/role-labels';
import {
  GAPS_RECOVERED_SQL,
  GAPS_SUMMARY_META_SQL,
  GAPS_SUMMARY_REFRESH_SQL,
  GAPS_SUMMARY_SQL,
  GAPS_SUMMARY_TABLE_SQL,
  GAPS_WORK_SQL,
} from '$lib/server/importer-gaps-sql';
import { filterGapWorks, GAP_FILTERS, imageHeadKind, type GapFilter } from '$lib/importer-gaps';

const ALLOWED: readonly string[] = SITE_STAFF_ROLES;
const store = new Map();
const flights = new Map();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 25;
// shortcut: 120 pages per call keeps /media's Telegram subrequests under the Worker per-invocation limit; the client
// asks for the next batch (`proximo`) until done.
const IMAGE_BATCH = 120;
const STALE_AFTER_MS = 6 * 60_000;
const REFRESH_COOLDOWN_MS = 30_000;
const EXPLICIT_FRESH_COOLDOWN_MS = 4_000;
let lastRefreshAttemptAt = 0;
let lastExplicitFreshAt = 0;
let backgroundRefresh: Promise<void> | null = null;

// B-098: open every page of the work's published chapters the way the reader does (/media/{id}, same session) and
// report the ones that do not answer with image bytes
async function checkImages(fetch: typeof globalThis.fetch, workId: string, from: number, env: any) {
  const { rows: batch } = await executePostgresSql(
    `SELECT c.id AS chapter_id, c.display_number, p.position, p.media_id,
            COUNT(*) OVER()::int AS total_pages
       FROM public.chapters c JOIN public.pages p ON p.chapter_id = c.id
      WHERE c.work_id = $1::uuid AND c.published_at IS NOT NULL
      ORDER BY c.chapter_order_key, p.position
      LIMIT $2 OFFSET $3`,
    [workId, IMAGE_BATCH, from],
    env
  );
  const total =
    batch.length > 0
      ? Number(batch[0].total_pages) || 0
      : from === 0
        ? 0
        : Number(
            (
              await executePostgresSql(
                `SELECT count(*)::int AS cnt
                   FROM public.chapters c JOIN public.pages p ON p.chapter_id = c.id
                  WHERE c.work_id = $1::uuid AND c.published_at IS NOT NULL`,
                [workId],
                env
              )
            ).rows[0]?.cnt ?? 0
          );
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
  return { total, desde: from, verificadas: batch.length, proximo: done < total ? done : null, quebradas };
}

const POSTGRES_BASE_ENV_SYMBOL = Symbol.for('nox.postgres.baseEnv');
function detachEnv(env: any): any {
  return env?.[POSTGRES_BASE_ENV_SYMBOL] ?? env;
}

function triggerBackgroundRefresh(env: any) {
  if (backgroundRefresh || Date.now() - lastRefreshAttemptAt < REFRESH_COOLDOWN_MS) return;
  lastRefreshAttemptAt = Date.now();
  const detached = detachEnv(env);
  backgroundRefresh = (async () => {
    try {
      await executePostgresSql(GAPS_SUMMARY_REFRESH_SQL, [], detached, undefined, { queryTimeoutMs: 40_000 });
      store.delete('gaps');
    } catch (err: any) {
      console.warn('[IMPORTER_GAPS_BG_REFRESH_FAIL]', err?.message || err);
    } finally {
      backgroundRefresh = null;
    }
  })();
}

// Reads persistent importer_gaps_summary (<30ms) with stale-while-revalidate >6min, falling back to GAPS_SUMMARY_SQL
// only when the persistent cache table does not exist.
async function summary(env: any, fresh: boolean) {
  if (fresh) {
    if (!backgroundRefresh && Date.now() - lastExplicitFreshAt >= EXPLICIT_FRESH_COOLDOWN_MS) {
      lastExplicitFreshAt = Date.now();
      lastRefreshAttemptAt = lastExplicitFreshAt;
      try {
        await executePostgresSql(GAPS_SUMMARY_REFRESH_SQL, [], env, undefined, { queryTimeoutMs: 40_000 });
      } catch (err: any) {
        if (!/does not exist|42P01/i.test(String(err?.message || ''))) throw err;
      }
    }
    store.delete('gaps');
  }
  return withSingleFlightCache(store, flights, 'gaps', 60_000, async () => {
    try {
      const [{ rows: metaRows }, { rows }] = await Promise.all([
        executePostgresSql(GAPS_SUMMARY_META_SQL, [], env),
        executePostgresSql(GAPS_SUMMARY_TABLE_SQL, [], env),
      ]);
      const meta = metaRows[0];
      if (!meta && rows.length === 0) {
        lastRefreshAttemptAt = Date.now();
        const refreshed = await executePostgresSql(GAPS_SUMMARY_REFRESH_SQL, [], env, undefined, { queryTimeoutMs: 40_000 });
        const { rows: populated } = await executePostgresSql(GAPS_SUMMARY_TABLE_SQL, [], env);
        return { computedAt: refreshed.rows[0]?.computed_at || new Date().toISOString(), works: populated };
      }
      const computedAt = meta?.computed_at ? new Date(meta.computed_at).toISOString() : new Date().toISOString();
      if (Date.now() - Date.parse(computedAt) > STALE_AFTER_MS) {
        triggerBackgroundRefresh(env);
      }
      return { computedAt, works: rows };
    } catch (err: any) {
      if (/does not exist|42P01/i.test(String(err?.message || ''))) {
        const { rows } = await executePostgresSql(GAPS_SUMMARY_SQL, [null], env, undefined, { queryTimeoutMs: 40_000 });
        return { computedAt: new Date().toISOString(), works: rows };
      }
      throw err;
    }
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
        executePostgresSql(`SELECT id, title, slug FROM public.works WHERE id = $1::uuid`, [workId], env),
        executePostgresSql(GAPS_WORK_SQL, [workId], env),
        executePostgresSql(GAPS_RECOVERED_SQL, [workId], env),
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
