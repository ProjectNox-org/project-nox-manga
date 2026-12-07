import { json, error } from '@sveltejs/kit';
import { executePostgresSql } from '$lib/server/postgres';
import type { RequestHandler } from './$types';

const ACCENT_FROM = 'áàâãäåéèêëíìîïóòôõöøúùûüýÿçñ';
const ACCENT_TO = 'aaaaaaeeeeiiiioooooouuuuyycn';

function foldAccents(str: string): string {
  return (str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function foldCompact(str: string): string {
  return foldAccents(str).replace(/[\s._-]+/g, '');
}

function scoreCandidate(username: string, displayName: string, q: string): number {
  const u = foldAccents(username);
  const d = foldAccents(displayName);
  const uc = foldCompact(username);
  const dc = foldCompact(displayName);
  const query = foldAccents(q);
  const queryCompact = foldCompact(q);

  if (!query) return 50;
  if (u === query || (queryCompact && uc === queryCompact)) return 100;
  if (d === query || (queryCompact && dc === queryCompact)) return 95;
  if (u.startsWith(query) || (queryCompact && uc.startsWith(queryCompact))) return 90;
  if (d.startsWith(query) || (queryCompact && dc.startsWith(queryCompact))) return 85;
  if (u.includes(query) || (queryCompact && uc.includes(queryCompact))) return 70;
  if (d.includes(query) || (queryCompact && dc.includes(queryCompact))) return 60;
  return 10;
}

function sqlFoldExpr(columnSql: string): string {
  return `translate(lower(COALESCE(${columnSql}, '')), '${ACCENT_FROM}', '${ACCENT_TO}')`;
}

function sqlCompactFoldExpr(columnSql: string): string {
  return `regexp_replace(${sqlFoldExpr(columnSql)}, '[\\s._-]+', '', 'g')`;
}

export const GET: RequestHandler = async ({ url, locals, platform }: any) => {
  const rawQuery = (url.searchParams.get('q') || '').trim();
  const cleanQ = rawQuery.replace(/^@/, '').trim().replace(/[%_\\]/g, '');
  const foldedQ = foldAccents(cleanQ);
  const compactQ = foldCompact(cleanQ);
  const scanId = url.searchParams.get('scan_id');

  // 1. Scan Context (se fornecido scan_id - exige autenticação)
  if (scanId) {
    if (!locals.user) {
      throw error(401, 'Não autenticado');
    }

    const candidates: Array<{
      type: 'user' | 'position' | 'all';
      id: string;
      username?: string;
      display_name?: string;
      avatar_id?: string | null;
      avatar_crop?: unknown;
      profileUrl?: string;
      label: string;
      sub: string;
      score?: number;
    }> = [];

    // Buscar cargos compatíveis (accent-folded)
    const posRes = await executePostgresSql<{ id: string; name: string }>(
      `SELECT id, name
       FROM scan_positions
       WHERE scan_id = $1
         AND ($2 = '' OR ${sqlFoldExpr('name')} LIKE $3)
       LIMIT 4;`,
      [scanId, foldedQ, `%${foldedQ}%`],
      platform?.env
    ).catch(() => ({ rows: [] }));

    for (const p of posRes.rows || []) {
      candidates.push({
        type: 'position',
        id: p.id,
        label: '@' + p.name,
        sub: `Notifica todos os ${p.name}s da Scan`,
        score: foldAccents(p.name).startsWith(foldedQ) ? 92 : 72
      });
    }

    // @todos para liderança
    if (locals.role === 'ADMIN' || locals.role === 'STAFF_SITE') {
      if ('todos'.includes(foldedQ) || 'everyone'.includes(foldedQ) || !foldedQ) {
        candidates.push({
          type: 'all',
          id: 'all',
          label: '@todos',
          sub: 'Notifica todos os membros da Scan',
          score: 80
        });
      }
    }

    // Membros da Scan (explicitly never selects email)
    const memRes = await executePostgresSql<{
      user_id: string;
      role: string;
      id: string;
      username: string;
      display_name: string;
      avatar_id: string | null;
      avatar_crop: unknown;
    }>(
      `SELECT sm.user_id, sm.role, m.id, m.username, m.display_name, m.avatar_id, m.avatar_crop
       FROM scan_members sm
       JOIN members m ON m.id = sm.user_id
       WHERE sm.scan_id = $1
       LIMIT 50;`,
      [scanId],
      platform?.env
    ).catch(() => ({ rows: [] }));

    for (const sm of memRes.rows || []) {
      if (!sm || !sm.username) continue;
      const score = scoreCandidate(sm.username, sm.display_name || '', cleanQ);
      if (!cleanQ || score >= 60) {
        candidates.push({
          type: 'user',
          id: sm.id,
          username: sm.username,
          display_name: sm.display_name,
          avatar_id: sm.avatar_id,
          avatar_crop: sm.avatar_crop,
          profileUrl: `/u/${encodeURIComponent(sm.username)}`,
          label: '@' + sm.username,
          sub: sm.display_name || sm.role || 'Membro',
          score
        });
      }
    }

    candidates.sort((a, b) => (b.score || 0) - (a.score || 0));

    return json(
      {
        ok: true,
        candidates: candidates.slice(0, 10).map(({ score: _score, ...rest }) => rest)
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=10'
        }
      }
    );
  }

  // 2. Public Platform Context (Comentários de Obras, Capítulos, Comunidade)
  // Searches normalized, accent-folded username AND display_name; NEVER selects or exposes email.
  const searchPattern = foldedQ ? `%${foldedQ}%` : '';
  const compactPattern = compactQ ? `%${compactQ}%` : '';
  const prefixPattern = foldedQ ? `${foldedQ}%` : '';
  const compactPrefixPattern = compactQ ? `${compactQ}%` : '';

  const uFold = sqlFoldExpr('username');
  const dFold = sqlFoldExpr('display_name');
  const uCompact = sqlCompactFoldExpr('username');
  const dCompact = sqlCompactFoldExpr('display_name');

  const pubRes = await executePostgresSql<{
    id: string;
    username: string;
    display_name: string;
    avatar_id: string | null;
    avatar_crop: unknown;
    xp: number;
  }>(
    `SELECT id, username, display_name, avatar_id, avatar_crop, xp
     FROM members
     WHERE (
       $1 = ''
       OR ${uFold} LIKE $2
       OR ${dFold} LIKE $2
       OR ($3 <> '' AND (${uCompact} LIKE $3 OR ${dCompact} LIKE $3))
     )
     ORDER BY
       CASE
         WHEN $1 = '' THEN 4
         WHEN ${uFold} = $1 OR ($4 <> '' AND ${uCompact} = $4) THEN 0
         WHEN ${dFold} = $1 OR ($4 <> '' AND ${dCompact} = $4) THEN 1
         WHEN ${uFold} LIKE $5 OR ($6 <> '' AND ${uCompact} LIKE $6) THEN 2
         WHEN ${dFold} LIKE $5 OR ($6 <> '' AND ${dCompact} LIKE $6) THEN 3
         ELSE 4
       END,
       xp DESC
     LIMIT 25;`,
    [foldedQ, searchPattern, compactPattern, compactQ, prefixPattern, compactPrefixPattern],
    platform?.env
  ).catch((err: any) => {
    throw error(500, 'Erro ao buscar membros: ' + (err?.message || 'Falha no banco de dados'));
  });

  const members = pubRes.rows || [];

  const rawList = members
    .filter((m) => m && m.username)
    .map((m) => ({
      type: 'user' as const,
      id: m.id,
      username: m.username,
      display_name: m.display_name,
      avatar_id: m.avatar_id,
      avatar_crop: m.avatar_crop,
      profileUrl: `/u/${encodeURIComponent(m.username)}`,
      label: '@' + m.username,
      sub: m.display_name || 'Leitor',
      xp: m.xp || 0,
      score: scoreCandidate(m.username, m.display_name || '', cleanQ)
    }));

  // Priorizar prefixos exatos, depois substring, depois XP
  rawList.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.xp - a.xp;
  });

  const candidates = rawList.slice(0, 10).map(({ xp: _xp, score: _score, ...rest }) => rest);

  return json(
    {
      ok: true,
      candidates
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=15'
      }
    }
  );
};
