// Fatia perfil / histórico / gamificação (Project Nox)
// Padrão do projeto: export default (app, pool)
const COOKIE = 'nox-auth-token';

async function userFromRequest(req, pool) {
  const t = req.cookies?.[COOKIE];
  if (!t) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.raw_user_meta_data
       FROM public.api_session s
       JOIN auth.users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`,
    [t]
  );
  return rows[0] ?? null;
}

const nivel = (xp) => Math.max(1, Math.floor(Math.sqrt(Math.max(0, xp) / 50)) + 1);

export default async function perfilRoutes(app, pool) {
  // Perfil do usuário logado
  app.get('/api/perfil', async (req, reply) => {
    const u = await userFromRequest(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });

    const { rows } = await pool.query(
      `SELECT id, username, display_name, bio, avatar_id, xp, created_at
         FROM public.members WHERE id = $1 LIMIT 1`,
      [u.id]
    );
    if (!rows[0]) {
      await pool.query(
        `INSERT INTO public.members (id, username, display_name, xp)
         VALUES ($1, $2, $2, 0) ON CONFLICT (id) DO NOTHING`,
        [u.id, u.email.split('@')[0]]
      );
    }
    const perfil = rows[0] ?? {
      id: u.id,
      username: u.email.split('@')[0],
      display_name: u.email.split('@')[0],
      bio: null,
      avatar_id: null,
      xp: 0,
    };

    const stats = await pool.query(
      `SELECT (SELECT count(*) FROM public.library WHERE user_id = $1)::int AS obras,
              (SELECT count(*) FROM public.reading WHERE user_id = $1)::int AS capitulos_lidos,
              (SELECT count(*) FROM public.reading WHERE user_id = $1 AND completed_at IS NOT NULL)::int AS capitulos_concluidos,
              (SELECT count(*) FROM public.comments WHERE user_id = $1 AND removed = false)::int AS comentarios`,
      [u.id]
    );

    return {
      ok: true,
      perfil: { ...perfil, email: u.email, nivel: nivel(perfil.xp ?? 0) },
      stats: stats.rows[0],
    };
  });

  // Editar nome de exibição e bio
  app.patch('/api/perfil', async (req, reply) => {
    const u = await userFromRequest(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });

    const b = req.body ?? {};
    const nome = typeof b.display_name === 'string' ? b.display_name.trim() : null;
    const bio = typeof b.bio === 'string' ? b.bio.trim() : null;
    if (nome !== null && (nome.length < 2 || nome.length > 40)) {
      return reply.code(400).send({ ok: false, error: 'nome_invalido' });
    }
    if (bio !== null && bio.length > 300) {
      return reply.code(400).send({ ok: false, error: 'bio_longa' });
    }

    await pool.query(
      `INSERT INTO public.members (id, username, display_name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [u.id, u.email.split('@')[0], u.email.split('@')[0]]
    );
    const { rows } = await pool.query(
      `UPDATE public.members
          SET display_name = COALESCE($2, display_name),
              bio = COALESCE($3, bio)
        WHERE id = $1
        RETURNING id, username, display_name, bio, xp`,
      [u.id, nome, bio]
    );
    return { ok: true, perfil: { ...rows[0], nivel: nivel(rows[0].xp ?? 0) } };
  });

  // Histórico de leitura
  app.get('/api/historico', async (req, reply) => {
    const u = await userFromRequest(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const limit = Math.min(Number(req.query?.limit ?? 20) || 20, 100);
    const { rows } = await pool.query(
      `SELECT r.chapter_id, r.page, r.max_page, r.completed_at, r.updated_at,
              c.number, c.display_number, c.title AS capitulo_titulo,
              w.slug AS obra_slug, w.title AS obra_titulo,
              (SELECT count(*) FROM public.pages p WHERE p.chapter_id = r.chapter_id)::int AS total_paginas
         FROM public.reading r
         JOIN public.chapters c ON c.id = r.chapter_id
         JOIN public.works w ON w.id = c.work_id
        WHERE r.user_id = $1
        ORDER BY r.updated_at DESC
        LIMIT $2`,
      [u.id, limit]
    );
    return { ok: true, total: rows.length, itens: rows };
  });

  // Gamificação: XP, nível e contadores
  app.get('/api/gamificacao', async (req, reply) => {
    const u = await userFromRequest(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const { rows } = await pool.query(
      `SELECT COALESCE(m.xp, 0)::int AS xp,
              (SELECT count(*) FROM public.reading WHERE user_id = $1 AND completed_at IS NOT NULL)::int AS capitulos_concluidos,
              (SELECT count(*) FROM public.library WHERE user_id = $1)::int AS obras_na_biblioteca,
              (SELECT count(*) FROM public.comments WHERE user_id = $1 AND removed = false)::int AS comentarios
         FROM (SELECT $1::uuid AS id) base
         LEFT JOIN public.members m ON m.id = base.id`,
      [u.id]
    );
    const r = rows[0];
    const xpAtual = r.xp ?? 0;
    const lv = nivel(xpAtual);
    const proximo = 50 * (lv ** 2);
    return { ok: true, xp: xpAtual, nivel: lv, xp_proximo_nivel: proximo, ...r };
  });
}
