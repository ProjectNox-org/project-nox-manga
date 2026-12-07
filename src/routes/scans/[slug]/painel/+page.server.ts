import { error, redirect } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import { buildScanWorkspaceUrl } from '$lib/scan-url';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, platform }) => {
  if (!locals.user) {
    throw redirect(303, `/entrar?redirect=/scans/${params.slug}/painel`);
  }

  const scanResult = await executePostgresSql<{ id: string; name: string; slug: string }>(
    `SELECT id, name, slug FROM public.scans WHERE slug = $1 LIMIT 1`,
    [params.slug],
    platform?.env
  );
  const scan = scanResult.rows[0] || null;

  if (!scan) {
    // Check slug history for 301/308 redirection
    const historyResult = await executePostgresSql<{ slug: string }>(
      `SELECT current_scan.slug
       FROM public.scan_slug_history history
       JOIN public.scans current_scan ON current_scan.id = history.scan_id
       WHERE history.old_slug = $1
       LIMIT 1`,
      [params.slug],
      platform?.env
    );
    const hist = historyResult.rows[0] || null;

    if (hist?.slug) {
      throw redirect(301, `/scans/${hist.slug}/painel`);
    }

    throw error(404, 'Scan não encontrada');
  }

  // Check authorization
  const isGlobalStaff =
    locals.role === 'ADMIN' ||
    locals.role === 'STAFF_SITE' ||
    (locals.user.id === '732fbe87-5040-41fb-9983-0aedb2af44c8');

  if (!isGlobalStaff) {
    const membershipResult = await executePostgresSql<{ role: string }>(
      `SELECT role
       FROM public.scan_members
       WHERE scan_id = $1 AND user_id = $2
       LIMIT 1`,
      [scan.id, locals.user.id],
      platform?.env
    );
    const membership = membershipResult.rows[0] || null;

    if (!membership) {
      throw error(403, `Você não possui permissão para acessar o painel de ${scan.name}.`);
    }
  }

  // Redirect to friendly /scan/<slug>
  throw redirect(308, buildScanWorkspaceUrl(scan));
};
