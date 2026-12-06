
export default async function instRoutes(app, pool) {
  app.get('/api/lancamentos', async (req) => {
    const limit = Math.min(parseInt(req.query.limit ?? '30', 10) || 30, 60);
    const { rows } = await pool.query(
      `SELECT c.id, c.number, c.display_number, c.title, c.published_at,
              w.slug AS obra_slug, w.title AS obra_titulo
         FROM chapters c JOIN works w ON w.id = c.work_id
        WHERE c.published_at IS NOT NULL AND w.published IS NOT FALSE
        ORDER BY c.published_at DESC LIMIT $1`, [limit]);
    return { ok: true, total: rows.length, itens: rows };
  });

  app.get('/api/u/:username', async (req, reply) => {
    const alvo = String(req.params.username).toLowerCase();
    const { rows } = await pool.query(
      `SELECT id, username, display_name, bio, avatar_id, xp, created_at
         FROM public.members
        WHERE lower(username) = $1 OR lower(display_name) = $1
        LIMIT 1`, [alvo]);
    if (!rows[0]) return reply.code(404).send({ ok: false, error: 'perfil_nao_encontrado' });
    const m = rows[0];
    const s = await pool.query(
      `SELECT (SELECT count(*) FROM public.library WHERE user_id = $1) AS obras,
              (SELECT count(*) FROM public.reading WHERE user_id = $1) AS capitulos,
              (SELECT count(*) FROM public.comments WHERE user_id = $1 AND removed = false) AS comentarios`,
      [m.id]);
    const xp = Number(m.xp ?? 0);
    return { ok: true, perfil: { ...m, nivel: Math.floor(Math.sqrt(1 + xp / 50)) }, stats: s.rows[0] };
  });

  app.get('/api/convite/:code', async (req, reply) => {
    const code = String(req.params.code).slice(0, 120);
    for (const t of ['scan_invites', 'editor_invites']) {
      const q = await pool.query(`SELECT * FROM public.${t} WHERE code = $1 LIMIT 1`, [code]).catch(() => null);
      if (q && q.rows[0]) return { ok: true, tipo: t, convite: q.rows[0] };
    }
    return reply.code(404).send({ ok: false, error: 'convite_invalido' });
  });
}
