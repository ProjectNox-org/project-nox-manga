
export default async function compatRoutes(app, pool) {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const crypto = await import('node:crypto');
  const dedupe = new Map();
  const vid = (req) => req.cookies?.['nox-visitor'] || req.cookies?.['nox-vid'] || null;
  async function usuario(req) {
    const t = req.cookies?.['nox-auth-token'];
    if (!t) return null;
    const { rows } = await pool.query(
      `SELECT u.id, u.email FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
        WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`, [t]);
    return rows[0] || null;
  }

  app.post('/api/chapters/:id/view', async (req, reply) => {
    const { id } = req.params;
    if (!UUID.test(id)) return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    const c = await pool.query('SELECT id, work_id FROM public.chapters WHERE id = $1 LIMIT 1', [id]);
    if (!c.rows[0]) return reply.code(404).send({ ok: false, erro: 'capitulo_nao_encontrado' });
    const u = await usuario(req);
    const chave = u ? `u:${u.id}` : `a:${vid(req) || req.ip}`;
    const k = `${id}:${chave}`;
    const agora = Date.now();
    if (dedupe.size > 2000) for (const [kk, vv] of dedupe) if (vv < agora) dedupe.delete(kk);
    if ((dedupe.get(k) || 0) > agora) return reply.send({ ok: true, deduplicado: true });
    dedupe.set(k, agora + 30 * 60 * 1000);
    await pool.query(
      `INSERT INTO public.chapter_views (chapter_id, work_id, user_id, anonymous_hash, origin)
       VALUES ($1, $2, $3, $4, 'WEB')`,
      [id, c.rows[0].work_id, u ? u.id : null,
       u ? null : crypto.createHash('sha256').update(String(vid(req) || req.ip)).digest('hex')]
    );
    return reply.send({ ok: true, registrado: true });
  });

  async function resumo(workId, visitante) {
    const { rows } = await pool.query(
      `SELECT round(avg(rating) FILTER (WHERE rating BETWEEN 1 AND 5)::numeric, 1) AS media,
              count(*) FILTER (WHERE rating BETWEEN 1 AND 5)::int AS total,
              count(*) FILTER (WHERE rating = 1)::int AS n1, count(*) FILTER (WHERE rating = 2)::int AS n2,
              count(*) FILTER (WHERE rating = 3)::int AS n3, count(*) FILTER (WHERE rating = 4)::int AS n4,
              count(*) FILTER (WHERE rating = 5)::int AS n5
         FROM public.work_ratings WHERE work_id = $1`, [workId]);
    const m = await pool.query(
      `SELECT rating FROM public.work_ratings WHERE work_id = $1
        AND (visitor_id = $2 OR ($3::uuid IS NOT NULL AND user_id = $3::uuid)) LIMIT 1`,
      [workId, visitante.cookie, visitante.user]);
    const r = rows[0] || {};
    return { media: r.media === null ? null : Number(r.media), total: r.total || 0,
      distribuicao: { 1: r.n1||0, 2: r.n2||0, 3: r.n3||0, 4: r.n4||0, 5: r.n5||0 },
      minha: m.rows[0]?.rating ?? null };
  }

  app.get('/api/works/:id/rating', async (req, reply) => {
    const { id } = req.params;
    if (!UUID.test(id)) return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    const u = await usuario(req);
    return reply.send({ ok: true, ...(await resumo(id, { cookie: vid(req), user: u ? u.id : null })) });
  });

  app.post('/api/works/:id/rating', async (req, reply) => {
    const { id } = req.params;
    if (!UUID.test(id)) return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    const rating = Number(req.body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return reply.code(400).send({ ok: false, erro: 'nota_invalida' });
    const w = await pool.query('SELECT id FROM public.works WHERE id = $1 LIMIT 1', [id]);
    if (!w.rows[0]) return reply.code(404).send({ ok: false, erro: 'obra_nao_encontrada' });
    const u = await usuario(req);
    if (u) await pool.query(
      `INSERT INTO public.members (id, username, display_name, xp) VALUES ($1,$2,$2,0) ON CONFLICT (id) DO NOTHING`,
      [u.id, u.email.split('@')[0]]);
    let visitante = vid(req);
    if (!visitante) { visitante = crypto.randomUUID(); reply.setCookie('nox-visitor', visitante, { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 31536000 }); }
    await pool.query(
      `INSERT INTO public.work_ratings (work_id, visitor_id, user_id, rating)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (work_id, visitor_id) DO UPDATE SET rating = EXCLUDED.rating,
         user_id = COALESCE(EXCLUDED.user_id, public.work_ratings.user_id), updated_at = now()`,
      [id, visitante, u ? u.id : null, rating]);
    return reply.send({ ok: true, ...(await resumo(id, { cookie: visitante, user: u ? u.id : null })) });
  });

  app.delete('/api/works/:id/rating', async (req, reply) => {
    const { id } = req.params;
    if (!UUID.test(id)) return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    const u = await usuario(req);
    const { rowCount } = await pool.query(
      `DELETE FROM public.work_ratings WHERE work_id = $1 AND (visitor_id = $2 OR ($3::uuid IS NOT NULL AND user_id = $3::uuid))`,
      [id, vid(req), u ? u.id : null]);
    return reply.send({ ok: true, removidas: rowCount });
  });

  app.get('/api/catalog/tags', async (req, reply) => {
    const { rows } = await pool.query(
      `SELECT t.id, t.name, t.slug, count(wt.work_id)::int AS obras
         FROM public.tags t LEFT JOIN public.work_tags wt ON wt.tag_id = t.id
        GROUP BY t.id, t.name, t.slug ORDER BY obras DESC, t.name ASC LIMIT 200`);
    reply.header('cache-control', 'public, max-age=300');
    return reply.send({ ok: true, total: rows.length, tags: rows });
  });

  app.get('/api/ranking/search', async (req, reply) => {
    const q = String(req.query?.q || '').trim();
    if (q.length < 2) return reply.code(400).send({ ok: false, erro: 'busca_curta' });
    const { rows } = await pool.query(
      `SELECT id, username, display_name, xp, avatar_id FROM public.members
        WHERE (username ILIKE $1 OR display_name ILIKE $1) AND (is_test IS NULL OR is_test = false)
        ORDER BY xp DESC LIMIT 20`, [`%${q}%`]);
    return reply.send({ ok: true, total: rows.length, itens: rows });
  });
}
