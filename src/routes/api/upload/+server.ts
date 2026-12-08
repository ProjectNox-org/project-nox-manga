import { json, isHttpError } from '@sveltejs/kit';
import { editor } from '$lib/server/db';
import { storeImage, RateLimitError } from '$lib/server/media';
import { executePostgresSql } from '$lib/server/postgres';
import { isSiteAdminRole } from '$lib/role-labels';

function extractErrorMessage(err: unknown, fallback: string): string {
  if (isHttpError(err)) {
    const body = err.body as { message?: string } | undefined;
    if (body?.message) return body.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export const POST = async ({ request, locals, url, platform }: any) => {
  try {
    if (!locals.user) {
      return json(
        { ok: false, error: 'Entre em uma conta confirmada para continuar.' },
        { status: 401 }
      );
    }

    const rawPurpose = url.searchParams.get('purpose') || request.headers.get('x-media-purpose');
    const scanId = url.searchParams.get('scan_id') || request.headers.get('x-scan-id');
    const workId = url.searchParams.get('work_id') || request.headers.get('x-work-id');
    const chapterId = url.searchParams.get('chapter_id') || request.headers.get('x-chapter-id') || undefined;
    const sessionId = url.searchParams.get('session_id') || request.headers.get('x-session-id');
    const platformEnv = platform?.env;

    let resolvedPurpose = rawPurpose;
    // Only identifiers authorized below reach storage metadata.
    let meta: { scanId?: string; chapterId?: string; workId?: string } = {};

    // If uploading candidate media for scan application / admission:
    if (['scan_candidate_logo', 'scan_candidate_banner', 'scan_candidate_media'].includes(rawPurpose || '')) {
      resolvedPurpose = rawPurpose || 'scan_candidate_media';
    } else if (scanId) {
      if (['scan_logo', 'scan_banner', 'scan_media'].includes(rawPurpose || '')) {
        // Check if caller is OWNER, ADMIN, MANAGER or platform ADMIN/MODERATOR
        if (!isSiteAdminRole(locals.role)) {
          const memRes = await executePostgresSql(
            `SELECT role FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false LIMIT 1;`,
            [scanId, locals.user.id],
            platformEnv
          );
          const member = memRes.rows[0];

          if (!member || !['OWNER', 'ADMIN', 'MANAGER'].includes(member.role)) {
            return json(
              { ok: false, error: 'Apenas o Dono ou Gerente da Scan podem alterar mídias institucionais.' },
              { status: 403 }
            );
          }
        }
        resolvedPurpose = resolvedPurpose || 'scan_media';
        meta = { scanId };
      } else {
        if (!workId) {
          return json(
            { ok: false, error: 'Identificador da obra (work_id) é obrigatório para envio de capítulos.' },
            { status: 400 }
          );
        }

        // Check per-work upload authorization using the database function
        const authRes = await executePostgresSql(
          `SELECT public.can_upload_to_scan_work($1, $2, $3) AS authorized;`,
          [scanId, workId, locals.user.id],
          platformEnv
        );
        const isAuthorized = Boolean(authRes.rows[0]?.authorized);

        if (!isAuthorized) {
          return json(
            { ok: false, error: 'Você não possui autorização para enviar capítulos desta obra ou a Scan está com envios pausados/em emergência.' },
            { status: 403 }
          );
        }
        resolvedPurpose = 'scan_chapter';
        meta = { scanId, workId, chapterId };
      }
    } else {
      // Normal platform manual upload: require site staff role
      editor(locals);
      // Platform staff manual uploads must strictly route to STAFF_STORAGE (never MANGA_STORAGE)
      if (!resolvedPurpose || resolvedPurpose === 'editorial') {
        resolvedPurpose = 'staff_manual';
      }
    }

    // Pass chapterId when uploading media associated with a chapter
    const result = await storeImage(request, locals.user.id, resolvedPurpose, meta);

    // If tracked by an upload session, touch session updated_at
    if (sessionId && /^[0-9a-f-]{36}$/.test(sessionId)) {
      try {
        await executePostgresSql(
          `UPDATE public.upload_sessions SET updated_at = now() WHERE id = $1;`,
          [sessionId],
          platformEnv
        );
      } catch {
        // Ignore upload session timestamp update failures
      }
    }

    return json(result);
  } catch (failure) {
    if (failure instanceof RateLimitError) {
      const retryAfter = failure.retryAfter;
      return json(
        { ok: false, error: 'Rate limit temporário. O envio será retomado automaticamente.', retryAfter },
        {
          status: 429,
          headers: { 'Retry-After': String(retryAfter) }
        }
      );
    }
    if (isHttpError(failure)) {
      return json(
        { ok: false, error: extractErrorMessage(failure, 'Falha na requisição de upload.') },
        { status: failure.status }
      );
    }
    return json(
      { ok: false, error: extractErrorMessage(failure, 'Falha ao processar envio de mídia.') },
      { status: 500 }
    );
  }
};
