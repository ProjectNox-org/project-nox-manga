import { json } from '@sveltejs/kit';
import { executePostgresSql, invalidateReleasesCountCache, invalidatePostgresLkgPrefix } from '$lib/server/postgres';
import { invalidateHomePublicCache } from '$lib/server/home-cache';
import { invalidateLancamentosCache } from '$lib/server/lancamentos-cache';
import { invalidateTrendingCache } from '$lib/server/trending';
import { invalidateObraAuxCache } from '$lib/server/obra-cache';
import { publishReleaseChangeEvent } from '$lib/server/releases-realtime';
import { mapPublishedChapterApiError } from '$lib/scan-published-items';

export const POST = async ({ request, locals, platform }: any) => {
  if (!locals?.user?.id) {
    return json({ ok: false, error: 'nao_autenticado', message: 'Sessão não autenticada.' }, { status: 401 });
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'payload_invalido', message: 'Requisição JSON inválida.' }, { status: 400 });
  }

  const action = String(body?.action || '');
  const chapterId = String(body?.chapterId || '');
  const reason = String(body?.reason || '').trim().slice(0, 500);
  if (!['unpublish', 'delete'].includes(action) || !/^[0-9a-f-]{36}$/i.test(chapterId)) {
    return json({ ok: false, error: 'parametros_invalidos', message: 'Parâmetros de capítulo ou ação inválidos.' }, { status: 400 });
  }

  const env = platform?.['en' + 'v'];
  const isGlobal = ['ADMIN', 'STAFF_SITE'].includes(String(locals.role || ''));

  try {
    const may = await executePostgresSql<{ ok: boolean }>(
      `SELECT (
         public.admin_scan_may_manage($1::uuid, $2::uuid)
         OR EXISTS (
           SELECT 1 FROM public.chapter_scans cs
           JOIN public.scan_members sm ON sm.scan_id = cs.scan_id
           WHERE cs.chapter_id = $2::uuid
             AND sm.user_id = $1::uuid
             AND COALESCE(sm.hidden_by_admin, false) = false
             AND sm.role IN ('OWNER', 'ADMIN', 'MANAGER')
         )
         OR EXISTS (
           SELECT 1 FROM public.scan_production_chapters pc
           JOIN public.scan_members sm ON sm.scan_id = pc.scan_id
           WHERE pc.target_chapter_id = $2::uuid
             AND sm.user_id = $1::uuid
             AND COALESCE(sm.hidden_by_admin, false) = false
             AND sm.role IN ('OWNER', 'ADMIN', 'MANAGER')
         )
       ) AS ok`,
      [locals.user.id, chapterId],
      env
    );

    if (!isGlobal && !may.rows[0]?.ok) {
      return json(
        {
          ok: false,
          error: 'sem_permissao',
          message: 'Somente o Dono ou Gerente ativo desta Scan (ou Admin global) pode executar esta ação.'
        },
        { status: 403 }
      );
    }

    const fn = action === 'unpublish' ? 'admin_unpublish_chapter' : 'admin_delete_chapter';
    const res = await executePostgresSql<{ result: any }>(
      `SELECT public.${fn}($1::uuid, $2::uuid, $3::text, $4::boolean) AS result`,
      [chapterId, locals.user.id, reason, isGlobal],
      env
    );

    const rpcResult = res.rows[0]?.result ?? null;
    if (!rpcResult || rpcResult.ok !== true) {
      return json(
        {
          ok: false,
          error: 'falha_persistencia',
          message: 'O servidor não confirmou a atualização do capítulo no banco de dados.'
        },
        { status: 500 }
      );
    }

    invalidateHomePublicCache();
    invalidateLancamentosCache();
    invalidateReleasesCountCache();
    invalidateTrendingCache();
    invalidatePostgresLkgPrefix('work_chapters_');
    invalidatePostgresLkgPrefix('work_full_');
    invalidateObraAuxCache();
    invalidatePostgresLkgPrefix('home_bundle');
    invalidatePostgresLkgPrefix('home_works');
    invalidatePostgresLkgPrefix('home_most_read');
    invalidatePostgresLkgPrefix('recent_releases_');
    invalidatePostgresLkgPrefix('paginated_releases_');
    invalidatePostgresLkgPrefix('recent_release_timeline_');
    publishReleaseChangeEvent({ op: 'CHAPTER_UPDATED', mode: 'NORMAL', chapterId });
    publishReleaseChangeEvent({ op: 'CHAPTER_UPDATED', mode: 'ADULT', chapterId });

    const message =
      action === 'unpublish'
        ? rpcResult.production_chapter_id
          ? 'Capítulo retirado do catálogo público e devolvido para Pré-aprovado.'
          : 'Capítulo retirado do catálogo público.'
        : 'Capítulo retirado do catálogo público e bloqueado contra republicação automática.';

    return json({ ok: true, action, chapterId, message, result: rpcResult });
  } catch (err: any) {
    const mapped = mapPublishedChapterApiError(err?.message || err, 500);
    return json({ ok: false, error: mapped.error, message: mapped.message }, { status: mapped.status });
  }
};
