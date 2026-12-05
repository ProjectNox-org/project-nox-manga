import { describe, expect, it } from 'vitest';
import { findGaps, summarizeThroughput, throughputCsv } from '../src/lib/importer-throughput';

const at = (min: number) => new Date(Date.UTC(2026, 11, 4, 12, min)).toISOString();
const series = (ns: number[]) => ns.map((n, i) => ({ at: at(i), n }));

describe('Importer throughput (M15)', () => {
  it('flags a run of 15+ empty minutes between publications, not leading or trailing zeros', () => {
    const s = series([0, 0, 3, ...Array(16).fill(0), 2, 0, 0]);
    expect(findGaps(s, 1)).toEqual([{ from: at(3), to: at(19), minutes: 16 }]);
    expect(findGaps(series([1, ...Array(14).fill(0), 1]), 1)).toEqual([]);
  });

  it('withholds percentiles without enough samples and reads idle vs stalled', () => {
    const base = { series: [], published: 0, durations: { n: 15, matched: 15, p: [10, 50, 90] } };
    const idle = summarizeThroughput('1h', { ...base, recent5: 0, ready_due: 0 });
    expect(idle.status).toBe('idle');
    expect(idle.durations).toMatchObject({ p50: 10, p95: null, p99: null });
    expect(summarizeThroughput('1h', { ...base, recent5: 0, ready_due: 40 }).status).toBe('stalled');
    expect(summarizeThroughput('1h', { ...base, recent5: 2, ready_due: 40 }).status).toBe('producing');
  });

  it('keeps total and average apart', () => {
    const r = summarizeThroughput('24h', { series: [{ at: at(0), n: 720 }], published: 720 });
    expect(r.published).toBe(720);
    expect(r.average).toBe(0.5);
    expect(r.peak).toBe(720);
  });

  it('exports both clocks and the unit', () => {
    const csv = throughputCsv([{ at: at(0), n: 30 }], 15).split('\n');
    expect(csv[0]).toBe('inicio_utc;inicio_brasilia;fim_utc;capitulos_publicados;capitulos_por_minuto');
    expect(csv[1]).toBe(`${at(0)};2026-12-04T09:00:00-03:00;${at(15)};30;2`);
  });
});
