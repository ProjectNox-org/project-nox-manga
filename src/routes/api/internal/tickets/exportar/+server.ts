import { json } from '@sveltejs/kit';
import { isSiteAdminRole } from '$lib/role-labels';
import { executePostgresSql } from '$lib/server/postgres';
import { toCsv } from '$lib/importer-activity';
import { reportFilterSql } from '$lib/server/report-tickets';

const EXPORT_MAX = 5000;
const COLS = ['id', 'created_at', 'status', 'priority', 'target_type', 'work_title', 'chapter_number', 'reason', 'details',
  'reporter', 'assigned', 'resolved_at', 'resolution_notes'] as const;
const HEAD = ['ticket_id', 'criado_em', 'status', 'prioridade', 'tipo', 'obra', 'capitulo', 'motivo', 'detalhes',
  'denunciante', 'responsavel', 'resolvido_em', 'resolucao'];

// M20: CSV of content reports with the same filters as the list (Líder/Moderador). Usernames only: no e-mail,
// IP, session or internal note leaves the panel.
export const GET = async ({ locals, url, platform }: any) => {
  if (!locals.user || !isSiteAdminRole(locals.role)) {
    return json({ error: 'Só Líder ou Moderador podem exportar tickets.' }, { status: 403 });
  }
  const status = url.searchParams.get('status') || 'ALL';
  const type = url.searchParams.get('type') || 'ALL';
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (!['ALL', 'NOVO', 'EM_ANALISE', 'RESOLVIDO', 'REJEITADO'].includes(status) || !['ALL', 'WORK', 'CHAPTER'].includes(type)) {
    return json({ error: 'Filtro inválido.' }, { status: 400 });
  }
  const params: any[] = [];
  const where = reportFilterSql(params, status, type, q);
  params.push(EXPORT_MAX);
  try {
    const { rows } = await executePostgresSql(
      `SELECT r.id, r.created_at, r.status, COALESCE(to_jsonb(r)->>'priority', 'NORMAL') AS priority, r.target_type,
              COALESCE(w.title, w2.title) AS work_title, ch.number AS chapter_number, r.reason, r.details,
              rep.username AS reporter, ass.username AS assigned, r.resolved_at, r.resolution_notes
         FROM public.reports r
         LEFT JOIN public.members rep ON rep.id = r.reporter_id
         LEFT JOIN public.members ass ON ass.id = r.assigned_to
         LEFT JOIN public.works w ON w.id = r.work_id
         LEFT JOIN public.chapters ch ON ch.id = r.chapter_id
         LEFT JOIN public.works w2 ON w2.id = ch.work_id
        WHERE true ${where}
        ORDER BY r.created_at DESC, r.id DESC LIMIT $${params.length}`,
      params,
      platform?.env
    );
    return new Response(toCsv(rows, COLS, HEAD), {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="tickets-${status.toLowerCase()}.csv"`,
        'cache-control': 'no-store'
      }
    });
  } catch (e: any) {
    console.error('[REPORT_EXPORT_FAIL]', e?.message || e);
    return json({ error: 'Não foi possível exportar agora. Tente de novo.' }, { status: 503 });
  }
};
