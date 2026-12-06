// Fatia social: avaliações de obras (1..5) e notificações do usuário.
// Regras preservadas do original (src/lib/server/ratings.ts e notifications.ts).

const cacheAvaliacao = new Map(); // workId -> { valor, ts }
const TTL_CACHE_MS = 60_000;

async function garantirMember(pool, u) {
  if (!u) return;
  await pool.query(
    `INSERT INTO public.members (id, username, display_name, xp)
     VALUES ($1, $2, $2, 0) ON CONFLICT (id) DO NOTHING`,
    [u.id, u.email.split('@')[0]]
  );
}

function usuario(req, pool) {
  const t = req.cookies?.['nox-auth-token'];
  if (!t) return null;
  return pool
    .query(
      `SELECT u.id, u.email FROM public.api_session s
         JOIN auth.users u ON u.id = s.user_id
        WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`,
      [t]
    )
    .then((r) => r.rows[0] || null)
    .catch(() => null);
}

function visita(req, reply) {
  let v = req.cookies?.['nox-visitor'];
  if (!v || !/^[a-f0-9-]{16,40}$/i.test(v)) {
    v = crypto.randomUUID();
    reply.setCookie('nox-visitor', v, { path: '/', maxAge: 60 * 60 * 24 * 365, sameSite: 'lax', httpOnly: true });
  }
  return v;
}

export default async function socialRoutes(app, pool) {
  // ---------- avaliações ----------
  app.get('/api/obras/:slug/avaliacoes', async (req, reply) => {
    const { slug } = req.params;
    const obra = await pool.query('SELECT id FROM public.works WHERE slug = $1 LIMIT 1', [slug]);
    if (!obra.rows[0]) return reply.code(404).send({ ok: false, error: 'obra_nao_encontrada' });
    const workId = obra.rows[0].id;

    const u = await usuario(req, pool);
    const vid = req.cookies?.['nox-visitor'] || '';

    const emCache = cacheAvaliacao.get(workId);
    const agora = Date.now();
    let resumo = emCache && agora - emCache.ts < TTL_CACHE_MS ? emCache.valor : null;

    if (!resumo) {
      const { rows } = await pool.query(
        `SELECT ROUND(AVG(rating) FILTER (WHERE rating BETWEEN 1 AND 5)::numeric, 1) AS media,
                COUNT(*) FILTER (WHERE rating BETWEEN 1 AND 5)::int AS total,
                COUNT(*) FILTER (WHERE rating = 1)::int AS c1,
                COUNT(*) FILTER (WHERE rating = 2)::int AS c2,
                COUNT(*) FILTER (WHERE rating = 3)::int AS c3,
                COUNT(*) FILTER (WHERE rating = 4)::int AS c4,
                COUNT(*) FILTER (WHERE rating = 5)::int AS c5
           FROM public.work_ratings WHERE work_id = $1`,
        [workId]
      );
      const r = rows[0];
      resumo = {
        media: r.media === null ? null : Number(r.media),
        total: r.total,
        distribuicao: { 1: r.c1, 2: r.c2, 3: r.c3, 4: r.c4, 5: r.c5 },
      };
      cacheAvaliacao.set(workId, { valor: resumo, ts: agora });
    }

    const minha = await pool.query(
      `SELECT rating FROM public.work_ratings
        WHERE work_id = $1 AND (visitor_id = $2 OR ($3::uuid IS NOT NULL AND user_id = $3::uuid))
        LIMIT 1`,
      [workId, vid, u?.id ?? null]
    );

    return { ok: true, ...resumo, minha: minha.rows[0]?.rating ?? null };
  });

  app.post('/api/avaliacoes', async (req, reply) => {
    const { slug, rating } = req.body || {};
    const nota = Number(rating);
    if (!Number.isInteger(nota) || nota < 1 || nota > 5) {
      return reply.code(400).send({ ok: false, error: 'nota_invalida', detalhe: 'inteiro de 1 a 5' });
    }
    const obra = await pool.query('SELECT id FROM public.works WHERE slug = $1 LIMIT 1', [slug]);
    if (!obra.rows[0]) return reply.code(404).send({ ok: false, error: 'obra_nao_encontrada' });

    const u = await usuario(req, pool);
    await garantirMember(pool, u);
    const vid = visita(req, reply);
    const workId = obra.rows[0].id;

    await pool.query(
      `INSERT INTO public.work_ratings (work_id, visitor_id, user_id, rating, updated_at)
       VALUES ($1, $2, $3::uuid, $4, now())
       ON CONFLICT (work_id, visitor_id)
       DO UPDATE SET rating = EXCLUDED.rating,
                     user_id = COALESCE(EXCLUDED.user_id, public.work_ratings.user_id),
                     updated_at = now()`,
      [workId, vid, u?.id ?? null, nota]
    );
    for (const k of cacheAvaliacao.keys()) if (k === workId) cacheAvaliacao.delete(k);
    return reply.code(201).send({ ok: true, avaliacao: nota });
  });

  app.delete('/api/avaliacoes/:slug', async (req, reply) => {
    const obra = await pool.query('SELECT id FROM public.works WHERE slug = $1 LIMIT 1', [req.params.slug]);
    if (!obra.rows[0]) return reply.code(404).send({ ok: false, error: 'obra_nao_encontrada' });
    const u = await usuario(req, pool);
    const vid = req.cookies?.['nox-visitor'] || '';
    const { rowCount } = await pool.query(
      `DELETE FROM public.work_ratings WHERE work_id = $1 AND (visitor_id = $2 OR ($3::uuid IS NOT NULL AND user_id = $3::uuid))`,
      [obra.rows[0].id, vid, u?.id ?? null]
    );
    for (const k of cacheAvaliacao.keys()) if (k === obra.rows[0].id) cacheAvaliacao.delete(k);
    return { ok: true, removidas: rowCount };
  });

  // ---------- notificações ----------
  app.get('/api/notificacoes', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const limit = Math.min(Math.max(parseInt(req.query.limit ?? '20', 10) || 20, 1), 100);
    const offset = Math.max(parseInt(req.query.offset ?? '0', 10) || 0, 0);
    const somenteNaoLidas = req.query.filtro === 'naolidas';

    const { rows } = await pool.query(
      `SELECT id, kind, type, title, body, href, priority, read_at, created_at
         FROM public.notifications
        WHERE user_id = $1 AND ($2 = false OR read_at IS NULL)
        ORDER BY created_at DESC
        LIMIT $3 OFFSET $4`,
      [u.id, somenteNaoLidas, limit, offset]
    );
    const tot = await pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE read_at IS NULL)::int AS nao_lidas
         FROM public.notifications WHERE user_id = $1`,
      [u.id]
    );
    return { ok: true, ...tot.rows[0], itens: rows };
  });

  app.post('/api/notificacoes/:id/lida', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const { rowCount } = await pool.query(
      'UPDATE public.notifications SET read_at = now() WHERE id = $1 AND user_id = $2 AND read_at IS NULL',
      [req.params.id, u.id]
    );
    return { ok: true, marcadas: rowCount };
  });

  app.post('/api/notificacoes/lidas', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'nao_autenticado' });
    const { rowCount } = await pool.query(
      'UPDATE public.notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL',
      [u.id]
    );
    return { ok: true, marcadas: rowCount };
  });
}
