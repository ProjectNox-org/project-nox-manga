const cache = new Map();
const TTL = 60_000;

function doCache(tipo) {
  const c = cache.get(tipo);
  if (c && Date.now() - c.t < TTL) return c.v;
  return null;
}
function setCache(tipo, v) { cache.set(tipo, { t: Date.now(), v }); }

export default async function rankingRoutes(app, pool) {
  const usuario = async (req) => {
    const tok = req.cookies?.['nox-auth-token'];
    if (!tok) return null;
    const { rows } = await pool.query(
      `SELECT u.id, u.email FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
        WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`, [tok]);
    return rows[0] ?? null;
  };

  const nivel = (xp) => Math.floor(Math.sqrt(1 + (xp || 0) / 50));

  async function montar(tipo, limite) {
    const base = tipo === 'capitulos'
      ? `SELECT m.id, m.username, m.display_name, m.avatar_id, m.name_color,
                m.equipped_title_id, m.xp,
                (SELECT count(*) FROM public.reading r WHERE r.user_id = m.id) AS capitulos_lidos
           FROM public.members m
          WHERE COALESCE(m.is_test, false) = false
          ORDER BY capitulos_lidos DESC, m.xp DESC, m.id ASC
          LIMIT $1`
      : `SELECT m.id, m.username, m.display_name, m.avatar_id, m.name_color,
                m.equipped_title_id, m.xp,
                (SELECT count(*) FROM public.reading r WHERE r.user_id = m.id) AS capitulos_lidos
           FROM public.members m
          WHERE COALESCE(m.is_test, false) = false AND m.xp > 0
          ORDER BY m.xp DESC, m.id ASC
          LIMIT $1`;
    const { rows } = await pool.query(base, [limite]);
    return rows.map((r, i) => ({
      posicao: i + 1,
      user_id: r.id,
      username: r.username,
      display_name: r.display_name || r.username,
      avatar_id: r.avatar_id,
      name_color: r.name_color,
      titulo: r.equipped_title_id,
      xp: r.xp ?? 0,
      nivel: nivel(r.xp),
      capitulos_lidos: Number(r.capitulos_lidos ?? 0)
    }));
  }

  app.get('/api/ranking', async (req) => {
    const tipo = req.query?.tipo === 'capitulos' ? 'capitulos' : 'xp';
    const limite = Math.min(Math.max(Number(req.query?.limit) || 50, 1), 100);
    let itens = doCache(`${tipo}:${limite}`);
    let cache_hit = true;
    if (!itens) {
      cache_hit = false;
      itens = await montar(tipo, limite);
      setCache(`${tipo}:${limite}`, itens);
    }
    let eu = null;
    const u = await usuario(req);
    if (u) {
      const { rows } = await pool.query(
        `SELECT m.id, m.username, m.display_name, m.xp,
                (SELECT count(*) FROM public.reading r WHERE r.user_id = m.id) AS capitulos_lidos
           FROM public.members m WHERE m.id = $1 LIMIT 1`, [u.id]);
      if (rows[0]) {
        const m = rows[0];
        const metrica = tipo === 'capitulos' ? Number(m.capitulos_lidos) : (m.xp ?? 0);
        const { rows: pos } = await pool.query(
          tipo === 'capitulos'
            ? `SELECT count(*)::int + 1 AS p FROM public.members m2
                WHERE COALESCE(m2.is_test,false)=false
                  AND (SELECT count(*) FROM public.reading r WHERE r.user_id=m2.id) > $1`
            : `SELECT count(*)::int + 1 AS p FROM public.members m2
                WHERE COALESCE(m2.is_test,false)=false AND m2.xp > $1`, [metrica]);
        eu = { posicao: pos[0].p, xp: m.xp ?? 0, nivel: nivel(m.xp), capitulos_lidos: Number(m.capitulos_lidos), display_name: m.display_name || m.username };
      }
    }
    return { ok: true, tipo, total: itens.length, cache_hit, itens, eu };
  });
}
