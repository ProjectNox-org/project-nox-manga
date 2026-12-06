import { json, error } from '@sveltejs/kit';
import { areSeasonsInstalled, executeSeasonReset } from '$lib/server/seasons-admin';

export const POST = async ({ request, locals, platform }: any) => {
  if (locals.role !== 'ADMIN') {
    error(403, 'Acesso restrito a administradores.');
  }

  const body = await request.json().catch(() => ({}));
  const confirmation = String(body.confirmation || '').trim();

  if (confirmation !== 'RESETAR XP') {
    error(400, 'Confirmação incorreta. Você deve digitar exatamente "RESETAR XP".');
  }
  // M27 B27-007: the client names the season it is closing; a second click finds another active season → 409.
  const expectedSeasonId = String(body.season_id || '').trim();
  if (!expectedSeasonId) error(400, 'Informe a temporada que está sendo encerrada.');

  // Safety guard: Automated and live resets are locked by default
  const isResetAllowed =
    platform?.env?.SEASON_RESET_ENABLED === 'true' ||
    process.env.SEASON_RESET_ENABLED === 'true';

  if (!isResetAllowed) {
    return json(
      {
        ok: false,
        error:
          'SEGURANÇA ATIVA: O reset real de XP está bloqueado no ambiente (SEASON_RESET_ENABLED=false). Nenhuma alteração foi realizada no banco.'
      },
      { status: 403 }
    );
  }

  const platformEnv = platform?.env;

  if (!(await areSeasonsInstalled(platformEnv))) {
    error(503, 'As tabelas de temporada não estão instaladas neste banco (migração pendente). Nenhum XP foi alterado.');
  }

  try {
    const out = await executeSeasonReset({
      expectedSeasonId,
      onlyIfDue: false,
      actorUserId: locals.user?.id || null,
      actorEmail: locals.user?.email || 'admin@nox.internal',
      trigger: 'manual',
      platformEnv
    });
    return json(out.body, { status: out.status });
  } catch (e: any) {
    console.error('[SEASON_RESET_FAIL]', e?.message || e);
    return json({ ok: false, error: 'O reset falhou e foi desfeito por inteiro. Nenhum XP foi alterado.' }, { status: 503 });
  }
};
