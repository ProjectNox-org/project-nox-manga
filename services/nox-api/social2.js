
// nox social2: follow, block, reactions, mentions
async function usuario(req, pool) {
  const tk = req.cookies && req.cookies['nox-auth-token'];
  if (!tk) return null;
  const q = await pool.query(
    `select u.id, u.email from public.api_session s
       join auth.users u on u.id = s.user_id
      where s.token = $1 and s.expires_at > now() limit 1`, [tk]);
  return q.rows[0] || null;
}
async function alvo(pool, nome) {
  if (!nome) return null;
  const q = await pool.query(
    `select id, username, display_name from public.members
      where lower(username) = lower($1) or lower(display_name) = lower($1) limit 1`, [nome]);
  return q.rows[0] || null;
}
export default async function social2Routes(app, pool) {
  app.get('/api/social/seguindo', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ erro: 'sem_sessao' });
    const { rows } = await pool.query(
      `select m.id, m.username, m.display_name, m.avatar_id, f.created_at
         from public.user_follows f join public.members m on m.id = f.following_id
        where f.follower_id = $1 order by f.created_at desc limit 200`, [u.id]);
    return { ok: true, total: rows.length, itens: rows };
  });

  app.post('/api/social/follow', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ erro: 'sem_sessao' });
    const nome = (req.body && (req.body.username || req.body.user_id)) || null;
    const t = await alvo(pool, nome);
    if (!t) return reply.code(404).send({ erro: 'perfil_nao_encontrado' });
    if (t.id === u.id) return reply.code(400).send({ erro: 'nao_pode_seguir_a_si' });
    const del = await pool.query(
      'delete from public.user_follows where follower_id=$1 and following_id=$2', [u.id, t.id]);
    if (del.rowCount) return { ok: true, seguindo: false };
    await pool.query(
      `insert into public.user_follows (follower_id, following_id) values ($1,$2)
       on conflict do nothing`, [u.id, t.id]);
    return { ok: true, seguindo: true };
  });

  app.post('/api/social/block', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ erro: 'sem_sessao' });
    const t = await alvo(pool, (req.body && (req.body.username || req.body.user_id)) || null);
    if (!t) return reply.code(404).send({ erro: 'perfil_nao_encontrado' });
    if (t.id === u.id) return reply.code(400).send({ erro: 'nao_pode_bloquear_a_si' });
    const del = await pool.query(
      'delete from public.user_blocks where user_id=$1 and blocked_id=$2', [u.id, t.id]);
    if (del.rowCount) return { ok: true, bloqueado: false };
    await pool.query(
      `insert into public.user_blocks (user_id, blocked_id) values ($1,$2)
       on conflict do nothing`, [u.id, t.id]);
    await pool.query('delete from public.user_follows where follower_id=$1 and following_id=$2', [u.id, t.id]);
    return { ok: true, bloqueado: true };
  });

  app.get('/api/capitulos/:id/reacoes', async (req, reply) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return reply.code(400).send({ erro: 'id_invalido' });
    const u = await usuario(req, pool);
    const vid = req.cookies && req.cookies['nox-visitor'];
    const quem = (u && u.id) || vid || null;
    const { rows } = await pool.query(
      `select emoji, count(*)::int as total from public.chapter_reactions
        where chapter_id = $1 group by emoji order by total desc`, [req.params.id]);
    let minhas = [];
    if (quem) {
      const r = await pool.query(
        `select emoji from public.chapter_reactions where chapter_id=$1 and visitor_id=$2`,
        [req.params.id, quem]);
      minhas = r.rows.map((x) => x.emoji);
    }
    return { ok: true, counts: Object.fromEntries(rows.map((r) => [r.emoji, r.total])), minhas };
  });

  app.post('/api/capitulos/:id/reacoes', async (req, reply) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return reply.code(400).send({ erro: 'id_invalido' });
    const emoji = String((req.body && req.body.emoji) || '').trim();
    if (!emoji || emoji.length > 16) return reply.code(400).send({ erro: 'emoji_invalido' });
    const uu = await usuario(req, pool);
    let vid = (uu && uu.id) || (req.cookies && req.cookies['nox-visitor']);
    if (!vid) {
      vid = crypto.randomUUID();
      reply.setCookie('nox-visitor', vid, { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 31536000 });
    }
    const del = await pool.query(
      'delete from public.chapter_reactions where chapter_id=$1 and visitor_id=$2 and emoji=$3',
      [req.params.id, vid, emoji]);
    if (del.rowCount) return { ok: true, ativa: false };
    await pool.query(
      `insert into public.chapter_reactions (chapter_id, visitor_id, emoji) values ($1,$2,$3)`,
      [req.params.id, vid, emoji]);
    return { ok: true, ativa: true };
  });

  app.get('/api/mentions/search', async (req, reply) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return reply.code(400).send({ erro: 'consulta_curta' });
    const { rows } = await pool.query(
      `select id, username, display_name, avatar_id from public.members
        where username ilike $1 or display_name ilike $1 order by username limit 10`, [q + '%']);
    return { ok: true, total: rows.length, itens: rows };
  });
}
