// Loja / economia de XP — regras espelhadas do original (api/shop/purchase + equip)
const KIND_COLUMN = {
  TITLE: 'equipped_title_id',
  BADGE: 'equipped_badge_id',
  PROFILE_BANNER: 'equipped_banner_id',
  BANNER: 'equipped_banner_id',
  COMMENT_BANNER: 'equipped_comment_banner_id',
  MEDAL: 'equipped_medal_id'
};
const nivel = (xp) => Math.floor(Math.sqrt(1 + (Number(xp) || 0) / 50));

async function usuario(req, pool) {
  const tok = req.cookies?.['nox-auth-token'];
  if (!tok) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`, [tok]);
  return rows[0] ?? null;
}

export default async function lojaRoutes(app, pool) {
  app.get('/api/loja', async (req, reply) => {
    const u = await usuario(req, pool);
    const { rows: itens } = await pool.query(
      `SELECT id, name, description, kind, price_xp, min_level, rarity, is_animated,
              asset_url, thumbnail_url, style_data, order_index
         FROM public.shop_items WHERE is_active ORDER BY order_index NULLS LAST, price_xp`);
    let donos = [], xp = 0, nivelAtual = 1;
    if (u) {
      const inv = await pool.query('SELECT item_id FROM public.member_inventory WHERE user_id = $1', [u.id]);
      donos = inv.rows.map((r) => r.item_id);
      const m = await pool.query('SELECT COALESCE(xp,0) AS xp FROM public.members WHERE id = $1', [u.id]);
      xp = Number(m.rows[0]?.xp ?? 0);
      nivelAtual = nivel(xp);
    }
    return reply.send({ ok: true, logado: !!u, xp, nivel: nivelAtual, itens, possui: donos });
  });

  app.post('/api/loja/comprar', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, erro: 'sem_sessao' });
    const itemId = String(req.body?.item_id ?? req.body?.itemId ?? '').trim();
    if (!itemId) return reply.code(400).send({ ok: false, erro: 'item_ausente' });

    const cli = await pool.connect();
    try {
      await cli.query('BEGIN');
      const it = await cli.query(
        'SELECT id, name, price_xp, min_level, is_active FROM public.shop_items WHERE id = $1 LIMIT 1', [itemId]);
      const item = it.rows[0];
      if (!item) { await cli.query('ROLLBACK'); return reply.code(404).send({ ok: false, erro: 'item_nao_encontrado' }); }
      if (item.is_active === false) { await cli.query('ROLLBACK'); return reply.code(400).send({ ok: false, erro: 'item_inativo' }); }

      const ja = await cli.query('SELECT 1 FROM public.member_inventory WHERE user_id = $1 AND item_id = $2 LIMIT 1', [u.id, itemId]);
      if (ja.rows.length) { await cli.query('ROLLBACK'); return reply.send({ ok: true, item_id: itemId, mensagem: 'Item já adquirido.' }); }

      const m = await cli.query('SELECT COALESCE(xp,0) AS xp FROM public.members WHERE id = $1 FOR UPDATE', [u.id]);
      if (!m.rows[0]) { await cli.query('ROLLBACK'); return reply.code(404).send({ ok: false, erro: 'perfil_ausente' }); }
      const xp = Number(m.rows[0].xp);
      const preco = Number(item.price_xp) || 0;
      const minNivel = Number(item.min_level) || 1;
      if (nivel(xp) < minNivel) { await cli.query('ROLLBACK'); return reply.code(400).send({ ok: false, erro: 'nivel_insuficiente', min_level: minNivel }); }
      if (preco > 0) {
        const upd = await cli.query('UPDATE public.members SET xp = xp - $1 WHERE id = $2 AND xp >= $1 RETURNING xp', [preco, u.id]);
        if (!upd.rows[0]) { await cli.query('ROLLBACK'); return reply.code(400).send({ ok: false, erro: 'xp_insuficiente' }); }
      }
      await cli.query(
        `INSERT INTO public.member_inventory (user_id, item_id, acquired_at, origin)
         VALUES ($1, $2, now(), 'SHOP') ON CONFLICT (user_id, item_id) DO NOTHING`, [u.id, itemId]);
      await cli.query('COMMIT');
      return reply.send({ ok: true, item_id: itemId, price_xp: preco, xp_restante: Math.max(0, xp - preco) });
    } catch (e) {
      await cli.query('ROLLBACK').catch(() => {});
      req.log.error({ err: e }, 'loja comprar');
      return reply.code(500).send({ ok: false, erro: 'erro_interno' });
    } finally { cli.release(); }
  });

  app.post('/api/loja/equipar', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, erro: 'sem_sessao' });
    const itemId = String(req.body?.item_id ?? req.body?.itemId ?? '').trim();
    if (!itemId) return reply.code(400).send({ ok: false, erro: 'item_ausente' });

    const it = await pool.query('SELECT kind FROM public.shop_items WHERE id = $1 LIMIT 1', [itemId]);
    const kind = String(req.body?.kind ?? it.rows[0]?.kind ?? '').toUpperCase();
    const col = KIND_COLUMN[kind];
    if (!col) return reply.code(400).send({ ok: false, erro: 'tipo_invalido' });

    const own = await pool.query('SELECT 1 FROM public.member_inventory WHERE user_id = $1 AND item_id = $2', [u.id, itemId]);
    if (!own.rows.length) return reply.code(400).send({ ok: false, erro: 'nao_pertence' });

    await pool.query(`UPDATE public.members SET ${col} = $1 WHERE id = $2`, [itemId, u.id]);
    return reply.send({ ok: true, item_id: itemId, campo: col });
  });

  app.get('/api/loja/inventario', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, erro: 'sem_sessao' });
    const { rows } = await pool.query(
      `SELECT i.item_id, i.origin, i.acquired_at, s.name, s.kind, s.rarity, s.thumbnail_url, s.asset_url
         FROM public.member_inventory i LEFT JOIN public.shop_items s ON s.id = i.item_id
        WHERE i.user_id = $1 ORDER BY i.acquired_at DESC`, [u.id]);
    return reply.send({ ok: true, itens: rows });
  });
}
