import { json, isHttpError } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { executePostgresSql } from '$lib/server/postgres';
import { RateLimitError, storeImage } from '$lib/server/media';
import {
  ALLOWED_SCAN_MEDIA_MIMES,
  isScanSettingsRole,
  isValidMediaUuid,
  SCAN_BANNER_MAX_BYTES,
  SCAN_LOGO_MAX_BYTES
} from '$lib/scan-settings-validation';

const ALLOWED_SCAN_PURPOSES = new Set(['scan_logo', 'scan_banner', 'scan_media']);
const CANDIDATE_SCAN_PURPOSES = new Set([
  'scan_candidate_logo',
  'scan_candidate_banner',
  'scan_candidate_media'
]);

function resolveHttpErrorMessage(err: unknown, fallback: string): string {
  if (isHttpError(err)) {
    const body = err.body as { message?: string } | undefined;
    if (body?.message) return body.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/**
 * Dedicated SvelteKit upload endpoint under /scan/* (never intercepted by Nginx /api/ -> Fastify api_session).
 * Enforces member_sessions auth, Scan leadership RBAC (OWNER/ADMIN/MANAGER or platform ADMIN) for existing scans
 * or authenticated user check for scan_candidate_* registration uploads,
 * MIME/size bounds (5MB logo, 10MB banner), and returns explicit JSON success/error payloads.
 */
export const POST: RequestHandler = async ({ request, locals, url, platform }) => {
  if (!locals.user) {
    return json(
      { ok: false, error: 'Sessão não autenticada ou expirada. Faça login novamente.', code: 'UNAUTHENTICATED' },
      { status: 401 }
    );
  }

  try {
    const rawPurpose = (url.searchParams.get('purpose') || request.headers.get('x-media-purpose') || '').trim();
    const rawScanId = (url.searchParams.get('scan_id') || request.headers.get('x-scan-id') || '').trim();
    const contentType = request.headers.get('content-type')?.toLowerCase() || '';

    let purpose = rawPurpose;
    let scanId = rawScanId;
    let formData: FormData | null = null;

    if (contentType.includes('multipart/form-data')) {
      try {
        formData = await request.formData();
        const fieldPurpose = formData.get('purpose');
        if (!purpose && typeof fieldPurpose === 'string') {
          purpose = fieldPurpose.trim();
        }
        const fieldScanId = formData.get('scan_id');
        if (!scanId && typeof fieldScanId === 'string') {
          scanId = fieldScanId.trim();
        }
      } catch {
        return json(
          { ok: false, error: 'Não foi possível ler os dados do arquivo enviado.' },
          { status: 400 }
        );
      }
    }

    const isCandidatePurpose = CANDIDATE_SCAN_PURPOSES.has(purpose);
    if (!ALLOWED_SCAN_PURPOSES.has(purpose) && !isCandidatePurpose) {
      return json(
        { ok: false, error: 'Finalidade de mídia inválida. Use scan_logo, scan_banner ou mídia de candidatura.' },
        { status: 400 }
      );
    }

    if (!isCandidatePurpose) {
      if (!isValidMediaUuid(scanId)) {
        return json(
          { ok: false, error: 'Identificador da Scan inválido ou ausente.' },
          { status: 400 }
        );
      }

      // Authorize Scan OWNER / ADMIN / MANAGER or platform ADMIN
      if (locals.role !== 'ADMIN') {
        const memberRes = await executePostgresSql<{ role: string }>(
          `SELECT role FROM public.scan_members
           WHERE scan_id = $1 AND user_id = $2 AND COALESCE(hidden_by_admin, false) = false
           LIMIT 1`,
          [scanId, locals.user.id],
          platform?.env
        );
        const memberRole = memberRes.rows[0]?.role;
        if (!isScanSettingsRole(memberRole, locals.role)) {
          return json(
            { ok: false, error: 'Apenas Dono ou Gerentes desta Scan podem alterar logo ou banner.', code: 'FORBIDDEN' },
            { status: 403 }
          );
        }
      }
    }

    const isLogoPurpose = purpose === 'scan_logo' || purpose === 'scan_candidate_logo';
    const maxBytes = isLogoPurpose ? SCAN_LOGO_MAX_BYTES : SCAN_BANNER_MAX_BYTES;
    const maxLabel = isLogoPurpose ? '5MB' : '10MB';

    if (formData) {
      const file = formData.get('file');
      if (!file || !(file instanceof Blob)) {
        return json({ ok: false, error: 'Nenhum arquivo de imagem foi enviado.' }, { status: 400 });
      }
      if (file.size === 0) {
        return json({ ok: false, error: 'O arquivo enviado está vazio (0 bytes).' }, { status: 400 });
      }
      if (file.size > maxBytes) {
        return json(
          { ok: false, error: `A imagem excede o limite máximo permitido de ${maxLabel}.`, code: 'PAYLOAD_TOO_LARGE' },
          { status: 413 }
        );
      }
      if (file.type && !(ALLOWED_SCAN_MEDIA_MIMES as readonly string[]).includes(file.type)) {
        return json(
          { ok: false, error: 'Formato não suportado. Envie PNG, JPG, WEBP ou GIF animado.', code: 'UNSUPPORTED_MEDIA_TYPE' },
          { status: 415 }
        );
      }
      if (!isCandidatePurpose && scanId) {
        formData.set('scan_id', scanId);
      }
      formData.set('purpose', purpose);
    }

    const stored = await storeImage(
      formData ?? request,
      locals.user.id,
      purpose,
      isCandidatePurpose ? {} : { scanId }
    );
    if (!stored?.id || !isValidMediaUuid(stored.id)) {
      return json(
        { ok: false, error: 'O armazenamento não retornou um identificador de mídia válido.' },
        { status: 502 }
      );
    }

    return json({
      ok: true,
      id: stored.id,
      mime: stored.mime,
      width: stored.width,
      height: stored.height,
      bytes: stored.bytes
    });
  } catch (err) {
    if (err instanceof RateLimitError) {
      return json(
        {
          ok: false,
          error: 'Limite temporário do armazenamento atingido. Aguarde alguns segundos e tente novamente.',
          retryAfter: err.retryAfter
        },
        {
          status: 429,
          headers: { 'Retry-After': String(err.retryAfter) }
        }
      );
    }
    if (isHttpError(err)) {
      return json(
        { ok: false, error: resolveHttpErrorMessage(err, 'Falha ao processar imagem.') },
        { status: err.status }
      );
    }
    const msg = resolveHttpErrorMessage(err, 'Falha ao armazenar imagem no servidor.');
    return json({ ok: false, error: msg }, { status: 502 });
  }
};
