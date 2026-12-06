import { randomUUID } from 'node:crypto';

// Fatia comentários: leitura pública por obra/capítulo, escrita autenticada.
export default async function commentsRoutes(app, pool) {
  const autor = `left(u.email, position('@' in u.email) - 1)`;

  async function userFromRequest(req) {
    const t = req.cookies?.['nox-auth-token'];
    if (!t) return null;
    const { rows } = await pool.query(
      `SELECT u.id, u.email FROM public.api_session s
         JOIN auth.users u ON u.id = s.user_id
        WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`,
      [t]
    );
    return rows[0] ?? null;
  }

  app.get('/api/comentarios', async (req, reply) => {
    const { capitulo, obra } = req.query;
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    if (!capitulo && !obra) return reply.code(400).send({ erro: 'informe_capitulo_ou_obra' });

    const { rows } = await pool.query(
      `SELECT c.id, c.body, c.created_at, c.parent_id, c.chapter_id, ${autor} AS autor
         FROM public.comments c
         JOIN auth.users u ON u.id = c.user_id
         JOIN public.works w ON w.id = c.work_id
        WHERE c.removed = false
          AND (($1::uuid IS NOT NULL AND c.chapter_id = $1::uuid) OR
               ($1::uuid IS NULL AND w.slug = $2))
        ORDER BY c.created_at DESC
        LIMIT $3 OFFSET $4`,
      [capitulo ?? null, obra ?? null, limit, offset]
    );
    return { total: rows.length, itens: rows };
  });

  app.post('/api/comentarios', async (req, reply) => {
    const user = await userFromRequest(req);
    if (!user) return reply.code(401).send({ erro: 'nao_autenticado' });

    const body = String(req.body?.body ?? '').trim();
    if (body.length < 1 || body.length > 2000) {
      return reply.code(400).send({ erro: 'corpo_invalido', limite: 2000 });
    }

    const recentes = await pool.query(
      `SELECT count(*)::int AS n FROM public.comments
        WHERE user_id = $1 AND created_at > now() - interval '1 minute'`,
      [user.id]
    );
    if (recentes.rows[0].n >= 5) return reply.code(429).send({ erro: 'muitos_comentarios' });

    const capId = req.body?.capitulo_id ?? null;
    const slug = req.body?.obra_slug ?? null;

    const alvo = await pool.query(
      capId
        ? `SELECT c.work_id, c.id AS chapter_id FROM public.chapters c WHERE c.id = $1 LIMIT 1`
        : `SELECT w.id AS work_id, NULL::uuid AS chapter_id FROM public.works w WHERE w.slug = $1 LIMIT 1`,
      [capId ?? slug]
    );
    if (!alvo.rows[0]) return reply.code(404).send({ erro: 'alvo_nao_encontrado' });

    const { work_id, chapter_id } = alvo.rows[0];
    const parent = req.body?.parent_id ?? null;

    const { rows } = await pool.query(
      `INSERT INTO public.comments (id, user_id, work_id, chapter_id, parent_id, body, removed, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, false, now(), now())
       RETURNING id, body, created_at, chapter_id, parent_id`,
      [randomUUID(), user.id, work_id, chapter_id, parent, body]
    );
    return reply.code(201).send({ ok: true, comentario: { ...rows[0], autor: user.email.split('@')[0] } });
  });

  app.delete('/api/comentarios/:id', async (req, reply) => {
    const user = await userFromRequest(req);
    if (!user) return reply.code(401).send({ erro: 'nao_autenticado' });
    const { rowCount } = await pool.query(
      `UPDATE public.comments SET removed = true, updated_at = now()
        WHERE id = $1 AND user_id = $2 AND removed = false`,
      [req.params.id, user.id]
    );
    if (!rowCount) return reply.code(404).send({ erro: 'comentario_nao_encontrado' });
    return { ok: true };
  });
}
