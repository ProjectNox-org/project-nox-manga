import { error } from '@sveltejs/kit';
import { loadYsqlImporterHeartbeat } from '$lib/server/importer-snapshot';
import { executePostgresSql, withPostgresReadSession } from '$lib/server/postgres';
import { isSiteAdminRole } from '$lib/role-labels';

export type HealthSeverity = 'OTIMO' | 'BOM' | 'ATENCAO' | 'RUIM' | 'CRITICO' | 'SEM_DADOS';
let cached: { at: number; payload: any } | null = null;
let flight: Promise<any> | null = null;
const HEALTH_STALE_TTL_MS = 120_000;
const missing = 'Não medido';

const numberOrNull = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

const component = (id: string, title: string, icon: string, details: Record<string, any> = {}) => ({
  id,
  title,
  icon,
  status: 'SEM_DADOS' as HealthSeverity,
  statusLabel: 'Sem dados',
  summary: 'Sem coletor para este componente.',
  trend24h: 'Sem histórico',
  trend7d: 'Sem histórico',
  derivation: 'Métricas reais agregadas do banco e telemetria.',
  details,
});

const emptyComponents = () => ({
  database: component('database', 'PostgreSQL & Pool', 'Database'),
  web: component('web', 'Web & Desktop', 'Globe'),
  mobile: component('mobile', 'Experiência Mobile', 'Smartphone'),
  importer: component('importer', 'Importer Engine', 'Cpu'),
  storage: component('storage', 'Manga Storage', 'HardDrive'),
  sources: component('sources', 'Fontes de Mídia', 'Layers'),
  auth: component('auth', 'Autenticação & Sessões', 'ShieldCheck'),
  reader: component('reader', 'Leitor de Capítulos', 'BookOpen'),
  postgrest: component('postgrest', 'API / PostgREST', 'Zap'),
  emails: component('emails', 'Serviço de Emails', 'Mail'),
  readiness: component('readiness', 'Capacidade & Expansão de Fontes', 'TrendingUp'),
});

const emptyPayload = (message: string) => ({
  overall: {
    status: 'ATENCAO' as HealthSeverity,
    statusLabel: 'VERIFICAÇÃO PARCIAL',
    message,
    criticalIssues: [],
    attentionIssues: ['Métricas de saúde temporariamente indisponíveis.'],
    trend24h: 'Sem dados',
    trend7d: 'Sem dados',
  },
  components: emptyComponents(),
  slowQueries: [],
  incidents: [],
  fetchedAt: new Date().toISOString(),
});

type ProbeResult = { ok: boolean; status: number; ms: number; bytes: number; text?: string; error?: string };
async function probe(target: string, ua: string): Promise<ProbeResult> {
  const t0 = performance.now();
  try {
    const res = await fetch(target, { headers: { 'user-agent': ua }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const isText = /json|text/.test(res.headers.get('content-type') || '');
    const buf = await res.arrayBuffer();
    return { ok: res.status < 400, status: res.status, ms: Math.round(performance.now() - t0), bytes: buf.byteLength, text: isText ? new TextDecoder().decode(buf) : undefined };
  } catch (e: any) {
    const error = e?.name === 'TimeoutError' ? 'sem resposta em 8 s' : e?.message || 'falha de rede';
    return { ok: false, status: 0, ms: Math.round(performance.now() - t0), bytes: 0, error };
  }
}
function rateProbe(c: any, r: ProbeResult, what: string, goodMs: number, warnMs: number) {
  c.details = {
    'O que foi medido': what,
    Resposta: r.status ? `HTTP ${r.status}` : r.error,
    'Tempo total': `${r.ms} ms`,
    Tamanho: r.bytes ? `${Math.round(r.bytes / 1024)} KB` : '—',
    Limites: `Bom < ${goodMs} ms · Atenção < ${warnMs} ms · Ruim acima`,
    'Medido em': new Date().toISOString(),
  };
  const status = !r.ok ? 'CRITICO' : r.ms < goodMs ? 'BOM' : r.ms < warnMs ? 'ATENCAO' : 'RUIM';
  c.status = status;
  c.statusLabel = status;
  c.summary = !r.ok
    ? `${what}: ${r.status ? `HTTP ${r.status}` : r.error}.`
    : `${what} carregou em ${r.ms} ms (medido agora pelo servidor, pelo endereço público).`;
}

export const load = async ({ locals, platform, url }: { locals: App.Locals; platform?: App.Platform; url?: URL }) => {
  if (!locals.user || !isSiteAdminRole(locals.role))
    error(403, 'Acesso exclusivo para administradores globais.');

  const now = Date.now();
  // "Atualizar" asks for a fresh collection; still at most one per 10 s so repeated clicks cannot load the database
  const forced = Boolean(url?.searchParams.has('atualizar'));
  if (cached) {
    const age = now - cached.at;
    if (age < (forced ? 10_000 : HEALTH_STALE_TTL_MS)) return cached.payload;
  }
  if (flight) return flight;

  flight = buildHealthPayload(locals, platform, url);
  try {
    return await flight;
  } finally {
    flight = null;
  }
};

async function buildHealthPayload(locals: App.Locals, platform?: App.Platform, url?: URL) {
  try {
    const ysqlStats = await withPostgresReadSession(
      platform?.env,
      async (sessionEnv) => {
        const sessionPlatform = platform ? { ...platform, env: sessionEnv } : { env: sessionEnv };
        const pingStart = Date.now();
        const pingMs = await executePostgresSql('SELECT 1', [], sessionEnv).then(
          () => Date.now() - pingStart,
          () => null,
        );
        const [hb, relRows, connRows, opsRows] = await Promise.all([
          loadYsqlImporterHeartbeat(sessionPlatform),
          executePostgresSql(
            `SELECT relname, GREATEST(0, reltuples::bigint)::int AS est
             FROM pg_class
             WHERE relname IN ('chapters', 'importer_lite_tasks')`,
            [],
            sessionEnv,
          ).catch(() => ({ rows: [] })),
          executePostgresSql(
            `SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS total_conn,
                    (SELECT count(*) FILTER (WHERE state = 'active') FROM pg_stat_activity WHERE datname = current_database())::int AS active_conn,
                    current_setting('max_connections')::int
                      - current_setting('superuser_reserved_connections')::int AS max_conn,
                    (SELECT count(*) FROM pg_locks WHERE NOT granted)::int AS waiting_locks,
                    (SELECT deadlocks FROM pg_stat_database WHERE datname = current_database())::bigint AS deadlocks`,
            [],
            sessionEnv,
          ).catch((err: any) => {
            console.warn('[HEALTH_DB_STATS_FAIL]', err?.message || err);
            return { rows: [] };
          }),
          // M10 collectors: aggregates only (no tokens, IPs, bot references or channel ids leave the database)
          executePostgresSql(
            `SELECT
               (SELECT coalesce(json_agg(x ORDER BY x.pool), '[]') FROM (
                  SELECT p.key AS pool, count(*)::int AS shards,
                         count(*) FILTER (WHERE s.write_status <> 'HEALTHY' OR s.read_status <> 'HEALTHY')::int AS unhealthy,
                         count(*) FILTER (WHERE s.cooldown_until > now())::int AS cooling,
                         max(s.error_rate)::float AS max_error_rate,
                         max(s.last_success_at) AS last_success_at,
                         max(s.updated_at) AS updated_at
                  FROM storage_shards s JOIN storage_pools p ON p.id = s.pool_id
                  WHERE s.enabled AND p.enabled GROUP BY p.key) x) AS storage,
               (SELECT json_build_object(
                  'healthy', count(*) FILTER (WHERE health = 'HEALTHY'),
                  'degraded', count(*) FILTER (WHERE health <> 'HEALTHY'),
                  'cooling', count(*) FILTER (WHERE cooldown_until > now()),
                  'updated_at', max(updated_at),
                  'degraded_list', coalesce(string_agg(source || ' (' || coalesce(left(last_error, 50), 'sem erro registrado') || ')', '; ' ORDER BY source) FILTER (WHERE health <> 'HEALTHY'), ''))
                FROM importer_lite_source_health) AS sources,
               (SELECT json_build_object(
                  'sent24h', count(*) FILTER (WHERE sent_at > now() - interval '24 hours'),
                  'failed24h', count(*) FILTER (WHERE terminal_at > now() - interval '24 hours' AND sent_at IS NULL),
                  'pending', count(*) FILTER (WHERE sent_at IS NULL AND terminal_at IS NULL),
                  'oldest_pending', min(created_at) FILTER (WHERE sent_at IS NULL AND terminal_at IS NULL),
                  'last_sent', max(sent_at),
                  'last_sent_account', max(sent_at) FILTER (WHERE canal = 'conta'),
                  'last_sent_scans', max(sent_at) FILTER (WHERE canal = 'scans'))
                FROM (
                  SELECT sent_at, terminal_at, created_at, 'conta' AS canal FROM account_email_outbox
                  UNION ALL
                  -- Scan e-mails (convites, avisos) use their own outbox: both are the site's e-mail service.
                  SELECT CASE WHEN status = 'SENT' THEN sent_at END,
                         CASE WHEN status = 'FAILED' THEN coalesce(lease_expires_at, created_at) END,
                         created_at, 'scans'
                  FROM scan_email_outbox_ysql) e) AS emails,
               (SELECT c.id FROM chapters c JOIN works w ON w.id = c.work_id
                 WHERE w.published AND w.age_rating < 18 AND c.published_at IS NOT NULL
                 ORDER BY c.published_at DESC LIMIT 1) AS probe_chapter,
               (SELECT json_build_object(
                  'active', count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now()),
                  'seen1h', count(*) FILTER (WHERE revoked_at IS NULL AND last_seen_at > now() - interval '1 hour'),
                  'last_seen', max(last_seen_at))
                FROM member_sessions) AS sessions`,
            [],
            sessionEnv,
          ).catch((err: any) => {
            console.warn('[HEALTH_OPS_STATS_FAIL]', err?.message || err);
            return { rows: [] };
          }),
        ]);
        return {
          hb,
          pingMs,
          relRows: relRows.rows || [],
          connRow: connRows.rows?.[0] || null,
          ops: opsRows.rows?.[0] || null,
        };
      },
      1,
    ).catch(() => null);

    const raw: any = null;
    const hb = ysqlStats?.hb || null;
    const t = hb
      ? {
          // A heartbeat without a timestamp is not evidence of liveness.
          created_at: hb.observedAt || hb.telemetry?.created_at || hb.created_at || null,
          rss_mb: numberOrNull(
            hb.memoryPressure?.rssMiB ?? hb.liveness?.memoryMiB?.rss ?? hb.telemetry?.rss_mb ?? hb.rss_mb,
          ),
          concurrency: numberOrNull(
            hb.chapterAdmission?.capacity ?? hb.chapterWorkers ?? hb.telemetry?.concurrency ?? hb.concurrency,
          ),
          active_jobs: Number(
            hb.chapterAdmission?.active ??
              hb.telemetry?.active_jobs ??
              hb.active_jobs ??
              0,
          ),
          cycle_reason:
            hb.adaptiveAdmission?.reason ||
            hb.telemetry?.cycle_reason ||
            hb.cycle_reason ||
            'Operação contínua Always-On',
        }
      : null;

    const fresh = Boolean(t?.created_at) && Date.now() - Date.parse(t!.created_at) < 180000;

    const db =
      raw?.database ||
      (ysqlStats?.connRow
        ? {
            current_connections: Number(ysqlStats.connRow.total_conn || 0),
            max_connections: Number(ysqlStats.connRow.max_conn) || 30,
            active_connections: Number(ysqlStats.connRow.active_conn || 0),
            waiting_locks: Number(ysqlStats.connRow.waiting_locks || 0),
            deadlocks: Number(ysqlStats.connRow.deadlocks || 0),
          }
        : null);

    // Database
    const database = component('database', 'PostgreSQL & Pool', 'Database', {
      Conexões: db ? `${db.current_connections} / ${db.max_connections}` : missing,
      'Locks aguardando': db?.waiting_locks ?? missing,
      'Deadlocks acumulados': db?.deadlocks ?? missing,
      Visibilidade: 'Sem pg_read_all_stats: estado das sessões de outros papéis fica oculto',
    });
    if (db && db.max_connections > 0) {
      const used = `${db.current_connections}/${db.max_connections}`;
      const ratio = db.current_connections / db.max_connections;
      if (ratio >= 0.9) {
        database.status = 'CRITICO';
        database.summary = `Pool quase esgotado: ${used} conexões.`;
      } else if (ratio >= 0.75) {
        database.status = 'ATENCAO';
        database.summary = `Uso de conexões elevado: ${used}.`;
      } else if (db.waiting_locks > 0) {
        database.status = 'ATENCAO';
        database.summary = `${db.waiting_locks} lock(s) aguardando; conexões ${used}.`;
      } else {
        database.status = 'BOM';
        database.summary = `${used} conexões, sem locks aguardando.`;
      }
      database.statusLabel = database.status;
    } else {
      database.summary = 'Consulta ao PostgreSQL falhou ou não retornou limites.';
    }

    // Importer
    const importer = component('importer', 'Importer Engine', 'Cpu', {
      'Última telemetria': t?.created_at ?? missing,
      'RSS RAM': t?.rss_mb != null ? `${t.rss_mb} MB` : missing,
      Concorrência: t?.concurrency ?? missing,
      'Jobs Ativos': t?.active_jobs ?? missing,
      Autotuner: t?.cycle_reason ?? missing,
    });
    if (t && !t.created_at) {
      importer.summary = 'Heartbeat sem timestamp: liveness não comprovada.';
    } else if (t) {
      importer.status = fresh ? 'BOM' : 'CRITICO';
      importer.statusLabel = fresh ? 'Online' : 'Offline';
      importer.summary = fresh
        ? 'Worker reportando normalmente.'
        : 'Worker inativo ou atrasado.';
    }

    // Publication & Backlog (fast catalog statistics without 215k-row table scans)
    const relMap = Object.fromEntries(
      (ysqlStats?.relRows || []).map((r: any) => [String(r.relname), Number(r.est || 0)]),
    );
    const queuedTotal = Number(hb?.eligibleJobs ?? relMap.importer_lite_tasks ?? 0);
    const publishedChapters = Number(
      hb?.ysqlTelemetry?.completedChapters ?? relMap.chapters ?? 0,
    );

    const publication = component('publication', 'Publicação & Backlog', 'Layers', {
      'Jobs Fila Total': queuedTotal,
      'Jobs Fresh (P0 elegíveis)': hb?.p0Summary?.eligibleCount ?? missing,
      'Capítulos Publicados (estimativa pg_class)': publishedChapters,
    });
    if (fresh) {
      publication.status = 'BOM';
      publication.statusLabel = publication.status;
      publication.summary = 'Fila lida do heartbeat atual do Importer.';
    } else {
      publication.summary = 'Sem heartbeat recente: fila não confirmada.';
    }

    // Storage
    const storage = component('storage', 'Manga Storage', 'HardDrive', {
      'Capítulos publicados (contexto)': publishedChapters,
    });
    storage.summary = 'Sem coletor de mídia/armazenamento.';

    const ops = ysqlStats?.ops || null;
    const ago = (iso: string | null | undefined) => {
      if (!iso) return 'nunca registrado';
      const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
      return min < 60 ? `há ${min} min` : min < 2880 ? `há ${Math.round(min / 60)} h` : `há ${Math.round(min / 1440)} dias`;
    };
    const setStatus = (c: ReturnType<typeof component>, status: HealthSeverity, summary: string) => {
      c.status = status;
      c.statusLabel = status;
      c.summary = summary;
    };

    // Storage: the router's own shard state (write/read status, cooldown, error rate)
    const pools: any[] = ops?.storage || [];
    for (const pool of pools) {
      storage.details[pool.pool] =
        `${pool.shards - pool.unhealthy}/${pool.shards} shards saudáveis` +
        (pool.cooling ? `, ${pool.cooling} em pausa` : '') +
        `; último envio ok ${ago(pool.last_success_at)}`;
    }
    if (pools.length) {
      const bad = pools.filter((p) => p.unhealthy >= p.shards || p.max_error_rate >= 0.5);
      const warn = pools.filter((p) => p.unhealthy > 0 || p.cooling > 0 || p.max_error_rate >= 0.1);
      if (bad.length) setStatus(storage, 'CRITICO', `Sem shard saudável ou erro ≥50%: ${bad.map((p) => p.pool).join(', ')}.`);
      else if (warn.length) setStatus(storage, 'ATENCAO', `Shards degradados ou em pausa: ${warn.map((p) => p.pool).join(', ')}.`);
      else setStatus(storage, 'BOM', `${pools.length} pools, todos os shards ativos saudáveis (estado do roteador de armazenamento).`);
    } else storage.summary = 'Estado dos shards não pôde ser lido.';
    storage.title = 'Armazenamento (Telegram)';

    const sources = component('sources', 'Fontes de Mídia', 'Layers');
    if (ops?.sources && ops.sources.healthy + ops.sources.degraded > 0) {
      const sh = ops.sources;
      sources.details = { Saudáveis: sh.healthy, Degradadas: sh.degraded, 'Em pausa (cooldown)': sh.cooling, 'Quais estão degradadas': sh.degraded_list || '—', 'Atualizado em': sh.updated_at };
      const total = sh.healthy + sh.degraded;
      const staleMin = (Date.now() - Date.parse(sh.updated_at)) / 60000;
      if (staleMin > 360) setStatus(sources, 'SEM_DADOS', `Estado das fontes não é atualizado ${ago(sh.updated_at)}.`);
      else if (sh.degraded / total >= 0.5) setStatus(sources, 'CRITICO', `${sh.degraded} de ${total} fontes degradadas.`);
      else if (sh.degraded > 0) setStatus(sources, 'ATENCAO', `${sh.degraded} de ${total} fontes degradadas; ${sh.healthy} saudáveis.`);
      else setStatus(sources, 'BOM', `${total} fontes saudáveis.`);
    } else sources.summary = 'Nenhuma fonte com estado registrado.';

    const auth = component('auth', 'Autenticação & Sessões', 'ShieldCheck');
    if (ops?.sessions) {
      const ss = ops.sessions;
      auth.details = { 'Sessões ativas': ss.active, 'Usadas na última hora': ss.seen1h, 'Último uso': ss.last_seen ?? missing };
      // Sessions in use prove logins work; their absence alone is not a failure (low traffic), so it stays unknown.
      if (ss.seen1h > 0) setStatus(auth, 'BOM', `${ss.seen1h} sessão(ões) em uso na última hora; ${ss.active} ativas.`);
      else auth.summary = `Nenhuma sessão usada na última hora (último uso ${ago(ss.last_seen)}): sem evidência recente.`;
    }

    // No browser telemetry (RUM) exists: measure the public site now, from the server, the way a visitor reaches it.
    const site = url?.protocol === 'https:' ? url.origin : 'https://projectnox.org';
    const UA_DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 NoxHealthProbe';
    const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 NoxHealthProbe';
    const [deskRes, mobRes, pagesRes] = await Promise.all([
      probe(`${site}/`, UA_DESKTOP),
      probe(`${site}/`, UA_MOBILE),
      ops?.probe_chapter ? probe(`${site}/api/chapters/${ops.probe_chapter}/pages`, UA_DESKTOP) : Promise.resolve(null),
    ]);
    const web = component('web', 'Web & Desktop', 'Globe');
    rateProbe(web, deskRes, 'Página inicial (desktop)', 1200, 3000);
    web.derivation = 'Sonda sintética executada pelo servidor (não é telemetria de navegadores reais).';
    const mobile = component('mobile', 'Experiência Mobile', 'Smartphone');
    rateProbe(mobile, mobRes, 'Página inicial (celular)', 1200, 3000);
    mobile.derivation = 'Sonda sintética executada pelo servidor (não é telemetria de navegadores reais).';
    const reader = component('reader', 'Reader (Páginas)', 'BookOpen');
    reader.derivation = 'Sonda sintética executada pelo servidor (não é telemetria de navegadores reais).';
    if (!pagesRes) reader.summary = 'Nenhum capítulo publicado para testar o leitor.';
    else if (!pagesRes.ok) rateProbe(reader, pagesRes, 'Lista de páginas do capítulo mais recente', 1200, 3000);
    else {
      let first: string | null = null;
      try {
        first = JSON.parse(pagesRes.text || '{}').pages?.[0]?.url || null;
      } catch {
        // not JSON: treated below as a chapter with no pages
      }
      const img = first ? await probe(new URL(first, site).toString(), UA_DESKTOP) : null;
      if (!img) setStatus(reader, 'CRITICO', 'Capítulo mais recente respondeu sem nenhuma página.');
      else rateProbe(reader, img, 'Primeira página do capítulo mais recente', 1500, 4000);
      reader.details['Lista de páginas'] = `${pagesRes.ms} ms`;
    }

    // The site queries PostgreSQL directly (no PostgREST in use): measure that round trip now.
    const postgrest = component('postgrest', 'API → PostgreSQL', 'Zap', {
      'Latência medida agora': ysqlStats?.pingMs != null ? `${ysqlStats.pingMs} ms` : missing,
      Limites: 'Bom < 150 ms · Atenção < 500 ms · Ruim ≥ 500 ms',
      'Medido em': new Date().toISOString(),
    });
    if (ysqlStats?.pingMs != null) {
      const ms = ysqlStats.pingMs;
      setStatus(postgrest, ms < 150 ? 'BOM' : ms < 500 ? 'ATENCAO' : 'RUIM', `Consulta de teste respondeu em ${ms} ms.`);
    } else setStatus(postgrest, 'CRITICO', 'Consulta de teste ao PostgreSQL falhou.');

    const emails = component('emails', 'Serviço de Emails', 'Mail');
    if (ops?.emails) {
      const em = ops.emails;
      emails.details = {
        'Aceitos pelo provedor (24h)': em.sent24h,
        'Falhas definitivas (24h)': em.failed24h,
        'Na fila': em.pending,
        'Mais antigo na fila': em.oldest_pending ?? '—',
        'Último aceito (conta: confirmação, senha)': em.last_sent_account ?? 'nunca',
        'Último aceito (scans: convites, avisos)': em.last_sent_scans ?? 'nunca',
        Observação: 'Aceito pelo provedor não confirma entrega na caixa do destinatário.',
      };
      const oldestMin = em.oldest_pending ? (Date.now() - Date.parse(em.oldest_pending)) / 60000 : 0;
      if (em.failed24h > 0 && em.sent24h === 0) setStatus(emails, 'CRITICO', `${em.failed24h} falha(s) e nenhum e-mail aceito nas últimas 24h.`);
      else if (em.failed24h > 0 || oldestMin > 30) setStatus(emails, 'ATENCAO', `${em.failed24h} falha(s) em 24h; ${em.pending} na fila${oldestMin > 30 ? `, a mais antiga ${ago(em.oldest_pending)}` : ''}.`);
      else if (em.sent24h > 0) setStatus(emails, 'BOM', `${em.sent24h} aceito(s) pelo provedor em 24h, fila em dia.`);
      else {
        emails.status = 'BOM';
        emails.statusLabel = 'Fila em dia';
        emails.summary = `Fila vazia e sem falhas nas últimas 24h (último envio aceito ${ago(em.last_sent)}).`;
      }
    }

    const readiness = component('readiness', 'Capacidade & Expansão de Fontes', 'TrendingUp', {
      'Capacidade de capítulos (worker)': t?.concurrency ?? missing,
      'Jobs ativos': t?.active_jobs ?? missing,
      'Fontes saudáveis': ops?.sources?.healthy ?? missing,
    });
    if (fresh && t?.concurrency) {
      const use = t.active_jobs / t.concurrency;
      setStatus(readiness, use >= 1 ? 'ATENCAO' : 'BOM', `${t.active_jobs}/${t.concurrency} vagas do worker em uso${use >= 1 ? ': sem folga para novas fontes' : ''}.`);
    } else readiness.summary = 'Sem heartbeat recente do Importer: capacidade não confirmada.';

    if (!t) importer.summary = 'Nenhum heartbeat do Importer encontrado: estado desconhecido.';
    const allComponents = [
      database,
      web,
      mobile,
      importer,
      publication,
      storage,
      sources,
      auth,
      reader,
      postgrest,
      emails,
      readiness,
    ];
    const LABELS: Record<HealthSeverity, string> = { OTIMO: 'Ótimo', BOM: 'Bom', ATENCAO: 'Atenção', RUIM: 'Ruim', CRITICO: 'Crítico', SEM_DADOS: 'Sem dados' };
    for (const c of allComponents) if (c.statusLabel === c.status) c.statusLabel = LABELS[c.status];
    const hasCritical = allComponents.some((c) => c.status === 'CRITICO');
    const hasWarningOrMissing = allComponents.some(
      (c) => c.status === 'ATENCAO' || c.status === 'SEM_DADOS' || c.status === 'RUIM',
    );
    const overallStatus: HealthSeverity = hasCritical
      ? 'CRITICO'
      : hasWarningOrMissing
        ? 'ATENCAO'
        : 'BOM';

    const payload = {
      overall: {
        status: overallStatus,
        statusLabel:
          overallStatus === 'CRITICO'
            ? 'CRÍTICA'
            : overallStatus === 'ATENCAO'
              ? 'VERIFICAÇÃO PARCIAL'
              : 'SAUDÁVEL',
        message: hasCritical
          ? 'Falha crítica detectada.'
          : hasWarningOrMissing
            ? 'Componentes sem dados ou requerem atenção.'
            : 'Sistema operando com métricas reais em baseline estável.',
        criticalIssues: allComponents
          .filter((c) => c.status === 'CRITICO')
          .map((c) => `${c.title}: ${c.summary}`),
        attentionIssues: allComponents
          .filter((c) => c.status === 'ATENCAO')
          .map((c) => `${c.title}: ${c.summary}`),
        unmeasuredCount: allComponents.filter((c) => c.status === 'SEM_DADOS').length,
        componentCount: allComponents.length,
        // No time series is collected yet; claiming "Estável" here was fabricated.
        trend24h: 'Sem histórico',
        trend7d: 'Sem histórico',
      },
      components: {
        database,
        web,
        mobile,
        importer,
        publication,
        storage,
        sources,
        auth,
        reader,
        postgrest,
        emails,
        readiness,
      },
      slowQueries: raw?.slow_queries || [],
      incidents: [],
      fetchedAt: new Date().toISOString(),
    };

    cached = { at: Date.now(), payload };
    return payload;
  } catch (e) {
    console.error(e);
    return emptyPayload('Erro ao carregar métricas. Tente atualizar em instantes.');
  }
}
