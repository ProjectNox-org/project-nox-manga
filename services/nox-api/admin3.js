export default async function admin3(app, pool) {
  const papel = async (req) => {
    const ck = req.cookies?.['nox-auth-token'];
    if (!ck) return null;
    const r = await pool.query(
      `select u.id, coalesce(ar.role,'USER') as role from public.api_session s
       join auth.users u on u.id = s.user_id
       left join public.access_roles ar on ar.user_id = u.id and ar.suspended = false
       where s.token = $1 and s.expires_at > now() limit 1`, [ck]);
    return r.rows[0] || null;
  };
  const okPapel = (role) => ['ADMIN','STAFF_SITE','GERENTE'].includes(role);
  app.get('/api/admin/obra/:id', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const u = await papel(req);
    reply.header('cache-control', 'no-store');
    if (!u) return reply.code(401).send({ ok: false, erro: 'sem_sessao' });
    if (!okPapel(u.role)) return reply.code(403).send({ ok: false, erro: 'sem_permissao' });
    const id = String(req.params.id || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    try {
      const w = await pool.query(
        `select id, slug, title, kind::text as kind, status::text as status, year, author, artist,
                views_total, published, age_rating, cover_id, updated_at,
                (select count(*)::int from public.chapters c where c.work_id = w.id) as capitulos,
                (select count(*)::int from public.chapters c where c.work_id = w.id and c.published_at is not null) as publicados
         from public.works w where w.id = $1`, [id]);
      if (!w.rows[0]) return reply.code(404).send({ ok: false, erro: 'obra_nao_encontrada' });
      const caps = await pool.query(
        `WITH caps AS (
           SELECT id, number, display_number, title, language, published_at
           FROM public.chapters
           WHERE work_id = $1
           ORDER BY number DESC
           LIMIT 100
         ), page_counts AS (
           SELECT p.chapter_id, count(*)::int AS paginas
           FROM public.pages p
           WHERE p.chapter_id IN (SELECT id FROM caps)
           GROUP BY p.chapter_id
         )
         SELECT caps.id, caps.number, caps.display_number, caps.title, caps.language, caps.published_at,
                COALESCE(pc.paginas, 0) AS paginas
         FROM caps
         LEFT JOIN page_counts pc ON pc.chapter_id = caps.id
         ORDER BY caps.number DESC`, [id]);
      return { ok: true, obra: w.rows[0], capitulos: caps.rows };
    } catch (e) {
      req.log.error({ e: String(e && e.message) }, 'admin obra detalhe');
      return reply.code(500).send({ ok: false, erro: 'erro_interno' });
    }
  });
  app.get('/api/admin/capitulo/:id', async (req, reply) => {
    const u = await papel(req);
    reply.header('cache-control', 'no-store');
    if (!u) return reply.code(401).send({ ok: false, erro: 'sem_sessao' });
    if (!okPapel(u.role)) return reply.code(403).send({ ok: false, erro: 'sem_permissao' });
    const id = String(req.params.id || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    const c = await pool.query(
      `select c.id, c.number, c.display_number, c.title, c.language, c.published_at,
              w.id as obra_id, w.slug as obra_slug, w.title as obra_titulo,
              (select count(*)::int from public.pages p where p.chapter_id = c.id) as paginas
       from public.chapters c join public.works w on w.id = c.work_id where c.id = $1`, [id]);
    if (!c.rows[0]) return reply.code(404).send({ ok: false, erro: 'capitulo_nao_encontrado' });
    return { ok: true, capitulo: c.rows[0] };
  });
}
