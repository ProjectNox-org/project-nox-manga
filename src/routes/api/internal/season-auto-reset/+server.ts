import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { executePostgresSql } from '$lib/server/postgres';
import { areSeasonsInstalled, executeSeasonReset } from '$lib/server/seasons-admin';

function safeTokenCompare(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function verifyAuthorization(request: Request, locals: App.Locals, platformEnv?: any): void {
  if (locals.user && locals.role === 'ADMIN') {
    return;
  }
  const expectedToken = platformEnv?.NOX_STORAGE_BRIDGE_TOKEN || env.NOX_STORAGE_BRIDGE_TOKEN;
  const authHeader = request.headers.get('authorization') || '';
  if (expectedToken && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (safeTokenCompare(token, expectedToken)) {
      return;
    }
  }
  error(401, 'Unauthorized');
}

export const POST: RequestHandler = async ({ request, locals, platform, url }) => {
  verifyAuthorization(request, locals, platform?.env);

  const platformEnv = platform?.env;
  const body = await request.json().catch(() => ({}));
  const dryRun = url.searchParams.get('dry_run') === '1' || body?.dryRun === true;

  if (!(await areSeasonsInstalled(platformEnv))) {
    error(503, 'As tabelas de temporada não estão instaladas neste banco (migração pendente).');
  }

  if (dryRun) {
    const activeRes = await executePostgresSql<{
      id: string;
      name: string;
      number: number;
      ends_at: string;
      due: boolean;
    }>(
      `SELECT id, name, number, ends_at, (ends_at <= now()) AS due
       FROM public.seasons
       WHERE is_active = true
       ORDER BY number DESC
       LIMIT 1;`,
      [],
      platformEnv
    );
    const active = activeRes.rows[0] || null;
    return json({
      ok: true,
      dry_run: true,
      season_id: active?.id ?? null,
      season_name: active?.name ?? null,
      ends_at: active?.ends_at ?? null,
      due: Boolean(active?.due)
    });
  }

  const isResetAllowed =
    platformEnv?.SEASON_RESET_ENABLED === 'true' ||
    process.env.SEASON_RESET_ENABLED === 'true';

  if (!isResetAllowed) {
    return json(
      {
        ok: false,
        skipped: true,
        reason: 'reset_disabled_in_env'
      },
      { status: 403 }
    );
  }

  try {
    const out = await executeSeasonReset({
      onlyIfDue: true,
      actorUserId: locals.user?.id || null,
      actorEmail: locals.user?.email || 'scheduler@nox.internal',
      trigger: 'auto',
      platformEnv
    });
    return json(out.body, { status: out.status });
  } catch (e: any) {
    console.error('[SEASON_AUTO_RESET_FAIL]', e?.message || e);
    return json({ ok: false, error: 'Falha no reset automático da temporada; transação revertida.' }, { status: 503 });
  }
};
