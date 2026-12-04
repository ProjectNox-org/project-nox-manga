// M15 Cap/min: windows, percentiles and the idle/stalled reading shared by the vazao endpoint and its panel.

export const THROUGHPUT_WINDOWS = {
  '1h': { interval: '1 hour', step: '1 minute', minutes: 60, stepMinutes: 1, label: 'última hora, barras de 1 min' },
  '6h': { interval: '6 hours', step: '5 minutes', minutes: 360, stepMinutes: 5, label: 'últimas 6 h, barras de 5 min' },
  '24h': { interval: '24 hours', step: '15 minutes', minutes: 1440, stepMinutes: 15, label: 'últimas 24 h, barras de 15 min' },
  '7d': { interval: '7 days', step: '6 hours', minutes: 10080, stepMinutes: 360, label: 'últimos 7 dias, barras de 6 h' },
} as const;
export type ThroughputWindow = keyof typeof THROUGHPUT_WINDOWS;

// Below these sample sizes a percentile is mostly one or two outliers: shown as "amostra insuficiente" instead.
export const PERCENTILE_MIN_SAMPLE = { p50: 10, p95: 20, p99: 100 } as const;
// A run of empty buckets this long is called out as a gap (Importer stopped or restarting), not left as flat zeros.
const GAP_MIN_MINUTES = 15;

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

export function summarizeThroughput(key: ThroughputWindow, row: any) {
  const win = THROUGHPUT_WINDOWS[key];
  const series: { at: string; n: number }[] = (row.series || []).map((b: any) => ({ at: new Date(b.at).toISOString(), n: Number(b.n) }));
  const published = Number(row.published || 0);
  const d = row.durations || {};
  const n = Number(d.n || 0);
  const p = (d.p || []) as (number | null)[];
  const pct = (i: number, k: keyof typeof PERCENTILE_MIN_SAMPLE) =>
    n >= PERCENTILE_MIN_SAMPLE[k] && p[i] != null ? round(Number(p[i]), 1) : null;
  const readyDue = Number(row.ready_due || 0);
  const recent5 = Number(row.recent5 || 0);
  return {
    janela: key,
    label: win.label,
    stepMinutes: win.stepMinutes,
    computedAt: new Date(row.computed_at || Date.now()).toISOString(),
    lastPublishedAt: row.last_published_at ? new Date(row.last_published_at).toISOString() : null,
    series,
    gaps: findGaps(series, win.stepMinutes),
    published,
    average: round(published / win.minutes),
    peak: Math.max(0, ...series.map((b) => b.n)),
    recent5,
    readyDue,
    // idle: nothing to do; stalled: work is ready but nothing was published in 5 min
    status: recent5 > 0 ? 'producing' : readyDue > 0 ? 'stalled' : 'idle',
    bySource: (row.by_source || []).map((s: any) => ({ source: s.source, n: Number(s.n) })),
    byPriority: (row.by_priority || []).map((s: any) => ({ label: s.p == null ? 'Sem tarefa registrada' : `P${s.p}`, n: Number(s.n) })),
    byWork: (row.by_work || []).map((s: any) => ({ workId: s.work_id, title: s.title || 'Obra sem título', n: Number(s.n) })),
    durations: { n, matched: Number(d.matched || 0), p50: pct(0, 'p50'), p95: pct(1, 'p95'), p99: pct(2, 'p99') },
  };
}

export function findGaps(series: { at: string; n: number }[], stepMinutes: number) {
  const gaps: { from: string; to: string; minutes: number }[] = [];
  let start = -1;
  // a gap only counts between publications: leading or trailing zeros are "nothing yet" / "nothing since", shown elsewhere
  const first = series.findIndex((b) => b.n > 0);
  for (let i = Math.max(first, 0); i < series.length; i++) {
    if (series[i].n === 0 && start < 0) start = i;
    if (series[i].n > 0 && start >= 0) {
      const minutes = (i - start) * stepMinutes;
      if (minutes >= GAP_MIN_MINUTES) {
        gaps.push({ from: series[start].at, to: new Date(Date.parse(series[i].at)).toISOString(), minutes });
      }
      start = -1;
    }
  }
  return gaps;
}

// CSV with both clocks and the unit in the header, so a spreadsheet cannot confuse a 15-minute count with a rate.
export function throughputCsv(series: { at: string; n: number }[], stepMinutes: number) {
  const local = (iso: string) =>
    // Brazil has had no daylight saving since 2019, so São Paulo is always -03:00
    new Date(iso).toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).replace(' ', 'T') + '-03:00';
  const lines = series.map((b) => {
    const end = new Date(Date.parse(b.at) + stepMinutes * 60_000).toISOString();
    return [b.at, local(b.at), end, b.n, round(b.n / stepMinutes)].join(';');
  });
  return ['inicio_utc;inicio_brasilia;fim_utc;capitulos_publicados;capitulos_por_minuto', ...lines].join('\n');
}
