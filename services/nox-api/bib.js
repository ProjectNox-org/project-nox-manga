// Biblioteca e progresso de leitura (fatia 06 — módulo biblioteca/progresso)
const COOKIE = 'nox-auth-token';

export default async function bibRoutes(app, pool) {
  async function user(req) {
    const t = req.cookies[COOKIE];
    if (!t) return null;
    const { rows } = await pool.query(
      `select s.user_id, u.email from public.api_session s
         join auth.users u on u.id = s.user_id
        where s.token = $1 and s.expires_at > now() limit 1`, [t]);
    return rows[0] || null;
  }

  // lista a biblioteca do usuário com último capítulo lido
  app.get('/api/biblioteca', async (req, reply) => {
    const u = await user(req);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const { rows } = await pool.query(
      `select w.id, w.slug, w.title, w.kind, w.cover_id,
              l.status, l.favorite, l.following, l.updated_at,
              ult.capitulo_id, ult.number as capitulo_numero, ult.page, ult.max_page
         from public.library l
         join public.works w on w.id = l.work_id
         left join lateral (
           select c.id as capitulo_id, c.number, r.page, r.max_page
             from public.reading r join public.chapters c on c.id = r.chapter_id
            where r.user_id = l.user_id and c.work_id = w.id
            order by r.updated_at desc limit 1
         ) ult on true
        where l.user_id = $1
        order by l.updated_at desc nulls last
        limit 100`, [u.user_id]);
    return { total: rows.length, itens: rows };
  });

  // adiciona/remove da biblioteca
  app.post('/api/biblioteca', async (req, reply) => {
    const u = await user(req);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const slug = typeof req.body?.slug === 'string' ? req.body.slug : '';
    const a0 = typeof req.body?.acao === 'string' ? req.body.acao : 'adicionar';
    const acao = ['remover','favoritar','desfavoritar'].includes(a0) ? a0 : 'adicionar';
    if (!slug) return reply.code(400).send({ ok: false, error: 'slug_obrigatorio' });
    const w = await pool.query('select id from public.works where slug = $1 limit 1', [slug]);
    if (!w.rows[0]) return reply.code(404).send({ ok: false, error: 'obra_nao_encontrada' });
    if (acao === 'favoritar' || acao === 'desfavoritar') {
      const fav = acao === 'favoritar';
      await pool.query(
        `insert into public.library (user_id, work_id, favorite, updated_at) values ($1, $2, $3, now())
         on conflict (user_id, work_id) do update set favorite = $3, updated_at = now()`,
        [u.user_id, w.rows[0].id, fav]);
      return { ok: true, favorito: fav };
    }
    if (acao === 'remover') {
      await pool.query('delete from public.library where user_id = $1 and work_id = $2', [u.user_id, w.rows[0].id]);
      return { ok: true, na_biblioteca: false };
    }
    await pool.query(
      `insert into public.library (user_id, work_id, updated_at)
       values ($1, $2, now())
       on conflict (user_id, work_id) do update set updated_at = now()`,
      [u.user_id, w.rows[0].id]);
    return { ok: true, na_biblioteca: true };
  });

  // progresso de um capítulo
  app.get('/api/progresso/:capituloId', async (req, reply) => {
    const u = await user(req);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const { rows } = await pool.query(
      'select chapter_id, page, max_page, completed_at, updated_at from public.reading where user_id = $1 and chapter_id = $2',
      [u.user_id, req.params.capituloId]);
    return rows[0] ? { ok: true, progresso: rows[0] } : { ok: true, progresso: null };
  });

  // grava progresso (idempotente, só avança max_page)
  app.post('/api/progresso', async (req, reply) => {
    const u = await user(req);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const capId = typeof req.body?.capitulo_id === 'string' ? req.body.capitulo_id : '';
    const page = Number(req.body?.page);
    if (!capId || !Number.isFinite(page) || page < 1) {
      return reply.code(400).send({ ok: false, error: 'capitulo_ou_pagina_invalido' });
    }
    const cap = await pool.query(
      `select c.id, (select count(*) from public.pages p where p.chapter_id = c.id) as total
         from public.chapters c where c.id = $1 limit 1`, [capId]);
    if (!cap.rows[0]) return reply.code(404).send({ ok: false, error: 'capitulo_nao_encontrado' });
    const total = Number(cap.rows[0].total);
    const pg = Math.min(Math.trunc(page), Math.max(total, 1));
    const { rows } = await pool.query(
      `insert into public.reading (user_id, chapter_id, page, max_page, started_at, updated_at)
       values ($1, $2, $3, $3, now(), now())
       on conflict (user_id, chapter_id) do update
         set page = excluded.page,
             max_page = greatest(public.reading.max_page, excluded.max_page),
             completed_at = case when excluded.max_page >= $4 and $4 > 0 then now() else public.reading.completed_at end,
             updated_at = now()
       returning page, max_page, completed_at`,
      [u.user_id, capId, pg, total]);
    return { ok: true, progresso: rows[0], total_paginas: total };
  });
}
