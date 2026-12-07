import { describe, expect, it, vi } from 'vitest';
import fsp from 'node:fs/promises';
import path from 'node:path';

const queryLog: { sql: string; params: any[] }[] = [];

vi.mock('$lib/server/postgres', () => {
  return {
    executePostgresSql: vi.fn(async (sql: string, params: any[] = []) => {
      queryLog.push({ sql, params });
      // Return one COMPLETED row (no CANCELLED rows since SQL filters them)
      if (sql.includes('FROM public.importer_staff_requests r')) {
        return {
          rows: [
            {
              id: 'req-completed-1',
              status: 'COMPLETED',
              reason: null,
              created_at: '2026-12-05T10:00:00Z',
              updated_at: '2026-12-05T10:30:00Z',
              cancelled_at: '2026-12-05T10:30:00Z',
              cancel_reason: 'Encerrada pela Staff',
              work_id: 'w-1',
              title: 'Obra Concluída',
              slug: 'obra-concluida',
              cover_id: null,
              aliases: [],
              kind: 'MANGA',
              work_status: 'ONGOING',
              age_rating: 12,
              year: 2024,
              synopsis: 'Sinopse',
              genres: [],
              total_published: 10,
              source_links: [],
              global_ch_per_min: 1,
              queue: null
            }
          ]
        };
      }
      return { rows: [] };
    })
  };
});

import { GET as getPrioridades } from '$lib/../routes/api/internal/importer/prioridades/+server';

describe('Onda 5E: Staff Priorities Visibility & Active Counter Cleanup', () => {
  it('excludes CANCELLED requests from SQL and returns activeCount: 0 when only COMPLETED remain', async () => {
    queryLog.length = 0;
    const res = await getPrioridades({
      locals: { user: { id: 'u-1' }, role: 'ADMIN' },
      platform: {}
    });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.activeCount).toBe(0);
    expect(body.active).toEqual([]);
    expect(body.history).toHaveLength(1);
    expect(body.history[0].status).toBe('COMPLETED');
    expect(queryLog[0]?.sql).toContain("WHERE r.status <> 'CANCELLED'");
  });

  it('excludes CANCELLED in importer-snapshot.ts while preserving internal audit table queries', async () => {
    const src = await fsp.readFile(
      path.join(process.cwd(), 'src/lib/server/importer-snapshot.ts'),
      'utf8'
    );
    expect(src).toContain("WHERE r.status <> 'CANCELLED'");
    expect(src).toContain('FROM public.importer_staff_audit');
    expect(src).toContain('activePrioritiesCount');
  });

  it('syncs ImporterPriorityPanel active count, hides badge at 0, and refreshes after cancel/prioritize', async () => {
    const [panelSrc, pageSrc, scansSrc, obraSrc] = await Promise.all([
      fsp.readFile(path.join(process.cwd(), 'src/lib/components/admin/ImporterPriorityPanel.svelte'), 'utf8'),
      fsp.readFile(path.join(process.cwd(), 'src/routes/admin/importer/+page.svelte'), 'utf8'),
      fsp.readFile(path.join(process.cwd(), 'src/routes/admin/scans/+page.svelte'), 'utf8'),
      fsp.readFile(path.join(process.cwd(), 'src/routes/admin/obras/[id]/+page.svelte'), 'utf8')
    ]);

    expect(panelSrc).toContain('onActiveCountChange');
    expect(panelSrc).toContain("r.status !== 'CANCELLED'");
    expect(panelSrc).not.toContain("? 'encerrada' : 'cancelada'");
    expect(pageSrc).toContain('data-testid="prioridades-tab-badge"');
    expect(pageSrc).toContain('activePriorityCount > 0');
    expect(pageSrc).toContain('pendingForceRefresh');
    expect(pageSrc).toContain('liveActivePriorityCount = 0');
    expect(scansSrc).toContain('<span>Configurar</span>');
    expect(obraSrc).toContain('.btn-copy {\n      margin-left: 0;\n    }');
  });
});
