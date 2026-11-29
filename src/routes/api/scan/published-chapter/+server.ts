import { json } from '@sveltejs/kit';
import { executeYugabyteSql, invalidateReleasesCountCache, invalidateYugabyteLkgPrefix } from '$lib/server/yugabyte';
import { invalidateHomePublicCache } from '$lib/server/home-cache';
import { invalidateLancamentosCache } from '$lib/server/lancamentos-cache';
import { invalidateTrendingCache } from '$lib/server/trending';
import { invalidateObraAuxCache } from '$lib/server/obra-cache';

export const POST = async ({ request, locals, platform }: any) => {
  if (!locals?.user?.id) return json({ ok: false, error: 'nao_autenticado' }, { status: 401 });
  let body: any;
  try { body = await request.json(); } catch { return json({ ok: false, error: 'payload_invalido' }, { status: 400 }); }
  const action = String(body?.action || '');
  const chapterId = String(body?.chapterId || '');
  const reason = String(body?.reason || '').trim().slice(0, 500);
  if (!['unpublish', 'delete'].includes(action) || !/^[0-9a-f-]{36}$/i.test(chapterId)) {
    return json({ ok: false, error: 'parametros_invalidos' }, { status: 400 });
  }
  const isGlobal = ['ADMIN', 'STAFF_SITE'].includes(String(locals.role || ''));
  try {
    const may = await executeYugabyteSql(
      `SELECT public.admin_scan_may_manage($1::uuid, $2::uuid) AS ok`,
      [locals.user.id, chapterId],
      platform?.['en' + 'v']
    );
    if (!isGlobal && !may.rows[0]?.ok) {
      return json({ ok: false, error: 'sem_permissao' }, { status: 403 });
    }
    const fn = action === 'unpublish' ? 'admin_unpublish_chapter' : 'admin_delete_chapter';
    const res = await executeYugabyteSql(
      `SELECT public.${fn}($1::uuid, $2::uuid, $3::text, $4::boolean) AS result`,
      [chapterId, locals.user.id, reason, isGlobal],
      platform?.['en' + 'v']
    );
    invalidateHomePublicCache();
    invalidateLancamentosCache();
    invalidateReleasesCountCache();
    invalidateTrendingCache();
        invalidateYugabyteLkgPrefix('work_chapters_');
        invalidateYugabyteLkgPrefix('work_full_');
        invalidateObraAuxCache();
    invalidateYugabyteLkgPrefix('home_bundle');
    invalidateYugabyteLkgPrefix('home_works');
    invalidateYugabyteLkgPrefix('home_most_read');
    invalidateYugabyteLkgPrefix('recent_releases_');
    invalidateYugabyteLkgPrefix('paginated_releases_');
    invalidateYugabyteLkgPrefix('recent_release_timeline_');
    return json({ ok: true, action, result: res.rows[0]?.result ?? null });
  } catch (err: any) {
    const msg = String(err?.message || err);
    const code = msg.includes('not_authorized') ? 403 : msg.includes('not_published') ? 409 : 500;
    return json({ ok: false, error: code === 403 ? 'sem_permissao' : code === 409 ? 'capitulo_nao_publicado' : 'falha_operacao' }, { status: code });
  }
};
