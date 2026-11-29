const nivel = (xp) => Math.floor(Math.sqrt(1 + Math.max(0, Number(xp || 0)) / 50));

async function usuario(req, pool) {
  const token = req.cookies && req.cookies['nox-auth-token'];
  if (!token) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`, [token]);
  return rows[0] || null;
}

export default async function conquistasRoutes(app, pool) {
  app.get('/api/conquistas', async (req, _reply) => {
    const u = await usuario(req, pool);
    const { rows: achs } = await pool.query(
      `SELECT id, title, description, category, icon, badge_color, xp_reward, condition_type,
              condition_value, is_secret, rarity, order_index
         FROM public.achievements
        WHERE retired_at IS NULL
        ORDER BY order_index, id`);
    let metrics = {};
    let xp = 0;
    let possui = new Map();
    if (u) {
      const [mRes, rAch, rMem] = await Promise.all([
        pool.query(
          `SELECT public.achievement_metrics($1, (SELECT reset_at FROM public.achievement_user_resets WHERE user_id = $1 LIMIT 1)) AS m`,
          [u.id]
        ),
        pool.query(
          `SELECT ma.achievement_id, ma.unlocked_at
             FROM public.member_achievements ma
             JOIN public.achievements a ON a.id = ma.achievement_id
            WHERE ma.user_id = $1 AND a.retired_at IS NULL`,
          [u.id]
        ),
        pool.query(`SELECT COALESCE(xp, 0)::int AS xp FROM public.members WHERE id = $1 LIMIT 1`, [u.id])
      ]);
      metrics = mRes.rows[0]?.m || {};
      xp = Number(rMem.rows[0]?.xp ?? 0);
      possui = new Map(rAch.rows.map((x) => [x.achievement_id, x.unlocked_at]));
    }
    const itens = achs.map((a) => {
      const key = String(a.condition_type || '').toUpperCase();
      const raw = metrics[key] ?? metrics[a.condition_type] ?? null;
      const v = raw === null || raw === undefined ? null : Number(raw);
      return {
        ...a,
        conquistado: possui.has(a.id),
        unlocked_at: possui.get(a.id) || null,
        progresso: v === null ? null : Math.min(100, Math.round((v / Math.max(1, Number(a.condition_value))) * 100)),
        atual: v
      };
    });
    return {
      ok: true,
      logado: !!u,
      total: itens.length,
      conquistados: itens.filter((i) => i.conquistado).length,
      xp,
      nivel: nivel(xp),
      itens
    };
  });

  app.post('/api/conquistas/avaliar', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, erro: 'sem_sessao' });
    const { rows } = await pool.query(`SELECT public.evaluate_achievements($1::uuid, 'RECONCILE') AS unlocked`, [u.id]);
    const novas = Array.isArray(rows[0]?.unlocked) ? rows[0].unlocked : [];
    return { ok: true, desbloqueadas: novas.map((n) => ({ id: n.id, title: n.title, xp_reward: n.xp })) };
  });
}
