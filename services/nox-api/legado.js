
import crypto from 'node:crypto';

async function usuario(req, pool) {
  const t = req.cookies?.['nox-auth-token'];
  if (!t) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`, [t]);
  return rows[0] || null;
}

export default async function legadoRoutes(app, pool) {
  // ---------- /api/releases ----------
  const cache = new Map();
  app.get('/api/releases', async (req, reply) => {
    const limit = Math.min(48, Math.max(1, parseInt(req.query.limit || '15', 10) || 15));
    const ct = req.query.cursorTime || null, ci = req.query.cursorId || null;
    const kind = req.query.kind && String(req.query.kind).toUpperCase() !== 'ALL' ? String(req.query.kind).toUpperCase() : null;
    const key = JSON.stringify([limit, ct, ci, kind]);
    const hit = cache.get(key);
    const ttl = (limit === 1 && !ct && !ci && !kind) ? 300000 : 30000;
    if (hit && hit.exp > Date.now()) { reply.header('x-cache', 'HIT'); return hit.val; }
    const args = [];
    const where = ['c.published_at IS NOT NULL', 'w.published IS NOT FALSE'];
    if (kind) { args.push(kind); where.push(`w.kind::text = $${args.length}`); }
    if (ct) { args.push(ct); where.push(`c.published_at <= $${args.length}`); }
    args.push(limit);
    let cur = '';
    if (ct && ci) { args.push(ci); cur = `AND NOT (c.published_at = $${args.length - 1} AND c.id = $${args.length})`; }
    const { rows } = await pool.query(
      `SELECT c.id, c.number, c.display_number, c.title, c.published_at,
              w.id AS work_id, w.slug AS work_slug, w.title AS work_title, w.cover_id
         FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE ${where.join(' AND ')} ${cur}
        ORDER BY c.published_at DESC, c.id DESC LIMIT $${args.length}`, args);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.work_id)) map.set(r.work_id, { workId: r.work_id, workSlug: r.work_slug,
        workTitle: r.work_title, coverId: r.cover_id, chapters: [] });
      map.get(r.work_id).chapters.push({ id: r.id, number: r.number, displayNumber: r.display_number,
        title: r.title, publishedAt: r.published_at });
    }
    const val = { releases: [...map.values()], count: rows.length,
      nextCursor: rows.length ? { cursorTime: rows[rows.length - 1].published_at, cursorId: rows[rows.length - 1].id } : null };
    cache.set(key, { val, exp: Date.now() + ttl });
    reply.header('cache-control', 'public, max-age=30');
    return val;
  });

  // ---------- /api/mihon/token ----------
  app.get('/api/mihon/token', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ error: 'Autenticação necessária' });
    const { rows } = await pool.query(
      `SELECT id, device_name, token_type, created_at, expires_at FROM public.mihon_tokens
        WHERE user_id = $1 AND revoked = false ORDER BY created_at DESC`, [u.id]);
    return { tokens: rows };
  });
  app.post('/api/mihon/token', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ error: 'Autenticação necessária' });
    const dn = String(req.body?.device_name || 'Mihon App').slice(0, 50);
    const token = crypto.randomBytes(32).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const { rows } = await pool.query(
      `INSERT INTO public.mihon_tokens (user_id, token_hash, token_type, scopes, expires_at, revoked, device_name)
       VALUES ($1, $2, 'mihon', ARRAY['read','progress'], now() + interval '365 days', false, $3)
       RETURNING id, device_name, expires_at`, [u.id, hash, dn]);
    reply.code(201);
    return { token, expires_at: rows[0].expires_at, id: rows[0].id };
  });
  app.delete('/api/mihon/token', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ error: 'Autenticação necessária' });
    const id = req.body?.id || req.query.id;
    if (!id) return reply.code(400).send({ error: 'id_obrigatorio' });
    const { rowCount } = await pool.query(
      `UPDATE public.mihon_tokens SET revoked = true WHERE id = $1 AND user_id = $2 AND revoked = false`, [id, u.id]);
    if (!rowCount) return reply.code(404).send({ error: 'token_nao_encontrado' });
    return { ok: true };
  });

  // ---------- /api/v1/* (compat legado) ----------
  app.all('/api/v1/*', async (req, reply) => {
    const parts = String(req.params['*'] || '').split('/').filter(Boolean);
    const head = parts[0];
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '30', 10) || 30));
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);

    if (head === 'catalog') {
      const off = (page - 1) * limit;
      const { rows } = await pool.query(
        `SELECT w.id, w.title, w.slug, w.kind::text AS kind, w.status::text AS status, w.cover_id,
                w.latest_chapter_published_at
           FROM works w WHERE w.published = true ORDER BY w.latest_chapter_published_at DESC NULLS LAST
          LIMIT $1 OFFSET $2`, [limit, off]);
      return { page, limit, works: rows };
    }
    if (head === 'works' && parts[1]) {
      const { rows } = await pool.query(
        `SELECT w.id, w.title, w.slug, w.synopsis, w.kind::text AS kind, w.status::text AS status,
                w.cover_id, w.aliases FROM works w WHERE w.slug = $1 LIMIT 1`, [parts[1]]);
      if (!rows[0]) return reply.code(404).send({ error: 'obra_nao_encontrada' });
      const { rows: caps } = await pool.query(
        `SELECT id, number, display_number, title, language, published_at FROM chapters
          WHERE work_id = $1 AND published_at IS NOT NULL ORDER BY number ASC`, [rows[0].id]);
      return { work: rows[0], chapters: caps };
    }
    if (head === 'chapters' && parts[1]) {
      const sub = parts[2] || '';
      if (sub === 'pages') {
        const { rows } = await pool.query(
          `SELECT p.position, p.media_id, p.width, p.height, m.mime
             FROM pages p LEFT JOIN media m ON m.id = p.media_id
            WHERE p.chapter_id = $1 ORDER BY p.position ASC`, [parts[1]]);
        return { chapter: parts[1], pages: rows };
      }
      const { rows } = await pool.query(
        `SELECT c.id, c.number, c.display_number, c.title, c.language, c.published_at, c.work_id,
                w.slug AS work_slug, w.title AS work_title
           FROM chapters c JOIN works w ON w.id = c.work_id WHERE c.id = $1 LIMIT 1`, [parts[1]]);
      if (!rows[0]) return reply.code(404).send({ error: 'capitulo_nao_encontrado' });
      return rows[0];
    }
    if (head === 'me') {
      const u = await usuario(req, pool);
      if (!u) return reply.code(401).send({ error: 'Autenticação necessária' });
      const { rows } = await pool.query(
        `SELECT id, username, display_name, bio, avatar_id, banner_id, xp, name_color,
                equipped_title_id, equipped_badge_id, created_at
           FROM public.members WHERE id = $1 LIMIT 1`, [u.id]);
      if (!rows[0]) return reply.code(404).send({ error: 'perfil_nao_encontrado' });
      return { member: rows[0] };
    }
    if (head === 'library') {
      const u = await usuario(req, pool);
      if (!u) return reply.code(401).send({ error: 'Autenticação necessária' });
      const { rows } = await pool.query(
        `SELECT l.work_id, l.status, l.favorite, l.following, l.updated_at,
                w.slug AS work_slug, w.title AS work_title, w.cover_id
           FROM public.library l JOIN public.works w ON w.id = l.work_id
          WHERE l.user_id = $1 ORDER BY l.updated_at DESC LIMIT $2`, [u.id, limit]);
      return { items: rows };
    }
    if (head === 'history') {
      const u = await usuario(req, pool);
      if (!u) return reply.code(401).send({ error: 'Autenticação necessária' });
      const { rows } = await pool.query(
        `SELECT r.chapter_id, r.page, r.max_page, r.completed_at, r.updated_at,
                c.number, c.display_number, w.slug AS work_slug, w.title AS work_title
           FROM public.reading r JOIN public.chapters c ON c.id = r.chapter_id
           JOIN public.works w ON w.id = c.work_id
          WHERE r.user_id = $1 ORDER BY r.updated_at DESC LIMIT $2`, [u.id, limit]);
      return { items: rows };
    }
    if (head === 'scans') {
      const { rows } = await pool.query(
        `SELECT id, name, slug, description, status, is_official FROM public.scans ORDER BY created_at LIMIT 50`);
      return { scans: rows };
    }
    return reply.code(404).send({ error: 'rota_v1_nao_mapeada', path: parts.join('/') });
  });
}
