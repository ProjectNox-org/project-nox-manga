import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { humanizeImporterError } from '../src/lib/importer-errors';
import { computePriorityProgress, formatDynamicQueuePosition } from '../src/lib/importer-priority';
import { GAPS_RECOVERED_SQL, GAPS_SUMMARY_SQL, GAPS_WORK_SQL } from '../src/lib/server/importer-gaps-sql';

describe('Onda 5B: Gaps false-positive fixes and Staff Priority calculations', () => {
  it('filters z|... chapters out of last_pos in SQL and migration', () => {
    const migration = readFileSync('supabase/migrations/20261206050000_importer_gaps_fix_false_positives.sql', 'utf8');
    expect(migration).toContain("WHERE pos LIKE 'n|%'");
    expect(migration).toContain('importer_lite_chapters');
    expect(migration).toContain('DROP TABLE IF EXISTS _tmp_gaps_readable');
    expect(GAPS_SUMMARY_SQL).toContain("WHERE pos LIKE 'n|%'");
    expect(GAPS_SUMMARY_SQL).toContain('canonical_chapter_key = ANY(rm.chapter_keys)');
    expect(GAPS_WORK_SQL).toContain('t.chapter_key = ANY(m.chapter_keys)');
    expect(GAPS_RECOVERED_SQL).toContain("LIKE 'n|%'");
  });

  it('never reports 100% progress while tasks remain pending or blocked (fixes 41/41 100% contradiction)', () => {
    const stats = computePriorityProgress({
      catalogPublished: 41,
      publishedSinceRequest: 0,
      pending: 1,
      running: 0,
      retryWait: 0,
      blocked: 0,
    });
    expect(stats.catalogPublished).toBe(41);
    expect(stats.publishedSinceRequest).toBe(0);
    expect(stats.pending).toBe(1);
    expect(stats.percent).toBe(0);

    const capped = computePriorityProgress({
      catalogPublished: 41,
      publishedSinceRequest: 999,
      pending: 1,
      blocked: 0,
    });
    expect(capped.percent).toBe(99);

    const done = computePriorityProgress({
      catalogPublished: 42,
      publishedSinceRequest: 1,
      pending: 0,
      blocked: 0,
    });
    expect(done.percent).toBe(100);
  });

  it('formats dynamic queue positions honestly with P0 awareness', () => {
    expect(formatDynamicQueuePosition({ running: 1, aheadP0: 2 }).badge).toBe('Em execução agora');
    expect(formatDynamicQueuePosition({ inReadyQueue: true, aheadTotal: 0, pending: 4 }).badge).toBe('Próxima da fila (#1)');
    expect(formatDynamicQueuePosition({ inReadyQueue: true, aheadTotal: 2, aheadP0: 1, pending: 4 }).detail).toContain('P0');
    expect(formatDynamicQueuePosition({ pending: 0, blocked: 3 }).badge).toBe('Bloqueada por falhas');
  });

  it('translates raw technical Importer errors into clear lay Portuguese with collapsible raw code', () => {
    const rate = humanizeImporterError('SOURCE_RATE_LIMITED: HTTP 429 from origin');
    expect(rate.title).toContain('Limite temporário');
    expect(rate.technicalCode).toContain('SOURCE_RATE_LIMITED');

    const unknown = humanizeImporterError('UPLOAD_OUTCOME_UNKNOWN:2');
    expect(unknown.title).toContain('Envio interrompido');
    expect(unknown.suggestion).toContain('editor da obra');
  });
});
