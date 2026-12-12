import { fail, redirect } from '@sveltejs/kit';
import {
  decideDeviceAuthByUserCode,
  getPendingDeviceAuthByUserCode,
  normalizeUserCode
} from '$lib/server/mihon-auth';
import { executePostgresSql } from '$lib/server/postgres';

const SCOPE_LABELS: Record<string, { title: string; description: string }> = {
  'catalog:read': {
    title: 'Catálogo e leitura',
    description: 'Consultar obras, capítulos e páginas oficiais.'
  },
  'profile:read': {
    title: 'Perfil, nível e conquistas',
    description: 'Exibir avatar, banner, título, XP, ranking e conquistas na extensão.'
  },
  'progress:sync': {
    title: 'Sincronização de leitura',
    description: 'Sincronizar histórico e página atual entre o aplicativo e sua conta.'
  },
  'library:sync': {
    title: 'Sincronização de biblioteca',
    description: 'Sincronizar favoritos e lista de obras seguidas.'
  },
  'adult:check': {
    title: 'Verificação etária (+18)',
    description: 'Consultar sua elegibilidade para o catálogo adulto configurado no site.'
  },
  'xp:claim': {
    title: 'Sessões validadas de XP (App Nox)',
    description: 'Enviar telemetria de leitura ativa do leitor oficial sujeita às regras antifraude e limites do servidor.'
  }
};

export const load = async ({ locals, url, platform }: any) => {
  const rawCode = url.searchParams.get('code') || '';
  const nextPath = `/mihon/autorizar${rawCode ? `?code=${encodeURIComponent(rawCode)}` : ''}`;

  if (!locals.user?.id) {
    redirect(303, `/entrar?next=${encodeURIComponent(nextPath)}`);
  }

  const normalized = normalizeUserCode(rawCode);
  const requestInfo = normalized ? await getPendingDeviceAuthByUserCode(normalized, platform?.env) : null;

  const memRes = await executePostgresSql<{
    username: string;
    display_name: string | null;
    age_status: string | null;
    suspended: boolean;
  }>(
    `SELECT m.username, m.display_name, m.age_status,
            COALESCE(ar.suspended, false) AS suspended
     FROM public.members m
     LEFT JOIN public.access_roles ar ON ar.user_id = m.id
     WHERE m.id = $1
     LIMIT 1;`,
    [locals.user.id],
    platform?.env
  ).catch(() => ({ rows: [] as any[] }));

  const memberRow = memRes.rows?.[0] || {
    username: locals.user.email?.split('@')[0] || 'membro',
    display_name: null,
    age_status: 'UNKNOWN',
    suspended: false
  };

  if (memberRow.suspended) {
    return {
      userCode: normalized || rawCode.trim().toUpperCase(),
      requestInfo: null,
      account: {
        username: memberRow.username,
        displayName: memberRow.display_name || memberRow.username,
        ageStatus: memberRow.age_status || 'UNKNOWN',
        suspended: true
      }
    };
  }

  return {
    userCode: normalized || rawCode.trim().toUpperCase(),
    requestInfo: requestInfo
      ? {
          userCode: requestInfo.user_code,
          deviceName: requestInfo.device_name,
          clientKind: requestInfo.client_kind,
          status: requestInfo.expired && requestInfo.status === 'PENDING' ? 'EXPIRED' : requestInfo.status,
          expiresAt: requestInfo.expires_at,
          scopes: (requestInfo.scopes || []).map((s: string) => ({
            id: s,
            ...(SCOPE_LABELS[s] || { title: s, description: 'Permissão de acesso à API Mihon.' })
          }))
        }
      : null,
    account: {
      username: memberRow.username,
      displayName: memberRow.display_name || memberRow.username,
      ageStatus: memberRow.age_status || 'UNKNOWN'
    }
  };
};

export const actions = {
  default: async ({ request, locals, platform }: any) => {
    if (!locals.user?.id) {
      return fail(401, { message: 'Entre na sua conta para autorizar o dispositivo.' });
    }

    const statusRes = await executePostgresSql<{ suspended: boolean }>(
      `SELECT COALESCE(ar.suspended, false) AS suspended
       FROM public.members m
       LEFT JOIN public.access_roles ar ON ar.user_id = m.id
       WHERE m.id = $1::uuid
       LIMIT 1;`,
      [locals.user.id],
      platform?.env
    ).catch(() => ({ rows: [] as Array<{ suspended: boolean }> }));
    if (statusRes.rows?.[0]?.suspended) {
      return fail(403, { message: 'Conta suspensa não pode autorizar dispositivos.' });
    }

    const form = await request.formData();
    const rawCode = String(form.get('user_code') || '').trim();
    const intent = String(form.get('intent') || '').trim().toLowerCase();
    const allowXpClaim = String(form.get('allow_xp') || '') === '1';

    if (intent !== 'approve' && intent !== 'deny') {
      return fail(400, { message: 'Ação inválida.' });
    }

    const result = await decideDeviceAuthByUserCode(
      {
        userCode: rawCode,
        userId: locals.user.id,
        decision: intent === 'approve' ? 'APPROVE' : 'DENY',
        allowXpClaim
      },
      platform?.env
    );

    if (!result.ok) {
      return fail(400, { message: result.error || 'Não foi possível processar a autorização.' });
    }

    return {
      success: true,
      decision: result.status,
      message:
        result.status === 'APPROVED'
          ? 'Dispositivo autorizado com sucesso! Você já pode voltar para o aplicativo Mihon.'
          : 'Autorização recusada. Nenhuma credencial foi emitida.'
    };
  }
};
