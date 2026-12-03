import { error } from '@sveltejs/kit';
import { loadYsqlImporterHeartbeat } from '$lib/server/importer-snapshot';
import { executeYugabyteSql, withYugabyteReadSession } from '$lib/server/yugabyte';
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
  summary: 'Métricas em coleta.',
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

export const load = async ({ locals, platform }: { locals: App.Locals; platform?: App.Platform }) => {
  if (!locals.user || !isSiteAdminRole(locals.role))
    error(403, 'Acesso exclusivo para administradores globais.');

  const now = Date.now();
  if (cached) {
    const age = now - cached.at;
    if (age < HEALTH_STALE_TTL_MS) return cached.payload;
  }
  if (flight) return flight;

  flight = buildHealthPayload(locals, platform);
  try {
    return await flight;
  } finally {
    flight = null;
  }
};

async function buildHealthPayload(locals: App.Locals, platform?: App.Platform) {
  try {
    const ysqlStats = await withYugabyteReadSession(
      platform?.env,
      async (sessionEnv) => {
        const sessionPlatform = platform ? { ...platform, env: sessionEnv } : { env: sessionEnv };
        const [hb, relRows, connRows] = await Promise.all([
          loadYsqlImporterHeartbeat(sessionPlatform),
          executeYugabyteSql(
            `SELECT relname, GREATEST(0, reltuples::bigint)::int AS est
             FROM pg_class
             WHERE relname IN ('chapters', 'importer_lite_tasks')`,
            [],
            sessionEnv,
          ).catch(() => ({ rows: [] })),
          executeYugabyteSql(
            `SELECT (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS total_conn,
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
        ]);
        return {
          hb,
          relRows: relRows.rows || [],
          connRow: connRows.rows?.[0] || null,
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
            max_connections: Number(ysqlStats.connRow.max_conn || 0),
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

    const web = component('web', 'Web & Desktop', 'Globe');
    const mobile = component('mobile', 'Experiência Mobile', 'Smartphone');
    const sources = component('sources', 'Fontes de Mídia', 'Layers');
    const auth = component('auth', 'Autenticação & Sessões', 'ShieldCheck');
    // Latency/errors used to be hard-coded ("66ms", "0"); nothing measures the reader yet.
    const reader = component('reader', 'Reader (Páginas)', 'BookOpen');
    reader.summary = 'Sem coletor de latência do leitor.';
    const postgrest = component('postgrest', 'API / PostgREST', 'Zap');
    const emails = component('emails', 'Serviço de Emails', 'Mail');
    const readiness = component(
      'readiness',
      'Capacidade & Expansão de Fontes',
      'TrendingUp',
    );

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
