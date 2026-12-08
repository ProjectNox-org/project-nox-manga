
const GESTORES = new Set(['ADMIN', 'STAFF_SITE', 'GERENTE']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function sessao(req, pool) {
  const token = req.cookies && req.cookies['nox-auth-token'];
  if (!token) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email, COALESCE(r.role, 'USER') AS role, COALESCE(r.suspended, false) AS suspended
       FROM public.api_session s
       JOIN auth.users u ON u.id = s.user_id
       LEFT JOIN public.access_roles r ON r.user_id = u.id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`,
    [token]
  );
  return rows[0] || null;
}

async function gestor(req, pool, reply) {
  const u = await sessao(req, pool);
  if (!u) { reply.code(401).send({ ok: false, erro: 'sem_sessao' }); return null; }
  if (u.suspended) { reply.code(403).send({ ok: false, erro: 'conta_suspensa' }); return null; }
  if (!GESTORES.has(String(u.role).toUpperCase())) { reply.code(403).send({ ok: false, erro: 'sem_permissao' }); return null; }
  return u;
}

export default async function adminRoutes(app, pool) {
  app.get('/api/admin/painel', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const u = await gestor(req, pool, reply);
    if (!u) return;
    const [{ rows: c }, { rows: com }] = await Promise.all([
      pool.query(`
        SELECT (SELECT count(*) FROM auth.users) AS usuarios,
               (SELECT count(*) FROM public.members) AS perfis,
               (SELECT count(*) FROM public.works) AS obras,
               (SELECT count(*) FROM public.chapters) AS capitulos,
               (SELECT count(*) FROM public.comments WHERE removed = false) AS comentarios,
               (SELECT count(*) FROM public.comments WHERE removed = true) AS comentarios_removidos,
               (SELECT count(*) FROM public.access_roles WHERE role = 'ADMIN' AND suspended = false) AS admins,
               (SELECT count(*) FROM public.scan_pipeline_stage_seen) AS scan_estagios`),
      pool.query(`
        SELECT c.id, c.created_at, c.removed, left(c.body, 200) AS trecho,
               left(u.email, position('@' in u.email) - 1) AS autor,
               w.slug AS obra_slug, w.title AS obra_titulo
          FROM public.comments c
          LEFT JOIN auth.users u ON u.id = c.user_id
          LEFT JOIN public.works w ON w.id = c.work_id
         ORDER BY c.created_at DESC LIMIT 50`)
    ]);
    return reply.header('cache-control', 'no-store').send({ ok: true, papel: u.role, contadores: c[0], comentarios: com });
  });

  app.post('/api/admin/comentarios/:id/remover', async (req, reply) => {
    const u = await gestor(req, pool, reply);
    if (!u) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    const { rows } = await pool.query(
      'UPDATE public.comments SET removed = true, updated_at = now() WHERE id = $1 AND removed = false RETURNING id',
      [req.params.id]
    );
    if (!rows[0]) return reply.code(404).send({ ok: false, erro: 'comentario_nao_encontrado' });
    return { ok: true, removidos: 1, por: u.role };
  });

  app.post('/api/admin/comentarios/:id/restaurar', async (req, reply) => {
    const u = await gestor(req, pool, reply);
    if (!u) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    const { rows } = await pool.query(
      'UPDATE public.comments SET removed = false, updated_at = now() WHERE id = $1 AND removed = true RETURNING id',
      [req.params.id]
    );
    if (!rows[0]) return reply.code(404).send({ ok: false, erro: 'comentario_nao_encontrado' });
    return { ok: true, restaurados: 1, por: u.role };
  });

  app.post('/api/admin/usuarios/:id/papel', async (req, reply) => {
    const u = await gestor(req, pool, reply);
    if (!u) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ ok: false, erro: 'id_invalido' });
    if (String(u.role).toUpperCase() !== 'ADMIN') return reply.code(403).send({ ok: false, erro: 'apenas_admin' });
    const papel = String((req.body || {}).papel || '').toUpperCase();
    if (!['ADMIN', 'STAFF_SITE', 'GERENTE', 'USER'].includes(papel))
      return reply.code(400).send({ ok: false, erro: 'papel_invalido' });
    const { rows } = await pool.query(
      `INSERT INTO public.access_roles (user_id, role, suspended)
       SELECT id, $2, false FROM auth.users WHERE id = $1
       ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, suspended = false
       RETURNING user_id, role`,
      [req.params.id, papel]
    );
    if (!rows[0]) return reply.code(404).send({ ok: false, erro: 'usuario_nao_encontrado' });
    return { ok: true, usuario: rows[0].user_id, papel: rows[0].role };
  });
}
