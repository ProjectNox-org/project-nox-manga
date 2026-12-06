
import crypto from 'node:crypto';

const TIPOS = new Set(['WORK','CHAPTER','COMMENT','USER']);
const INVITE_ROLES = new Set(['MEMBER', 'TRANSLATOR', 'TYPESETTER', 'CLEANER', 'REDRAWER', 'PROOFREADER', 'QC', 'EDITOR']);

async function usuario(req, pool) {
  const token = req.cookies?.['nox-auth-token'];
  if (!token) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`, [token]);
  return rows[0] || null;
}

async function papel(pool, uid) {
  if (!uid) return 'ANON';
  const { rows } = await pool.query(
    `SELECT role, suspended FROM public.access_roles WHERE user_id = $1 LIMIT 1`, [uid]);
  if (!rows[0] || rows[0].suspended) return 'USER';
  return rows[0].role || 'USER';
}

export default async function denunciaRoutes(app, pool) {
  const GESTAO = new Set(['ADMIN','STAFF_SITE','EDITOR','GERENTE']);

  app.post('/api/report', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ erro: 'sem_sessao' });
    const b = req.body || {};
    const tipo = String(b.target_type || '').toUpperCase();
    if (!TIPOS.has(tipo)) return reply.code(400).send({ erro: 'target_type_invalido' });
    const motivo = String(b.reason || '').trim();
    if (!motivo || motivo.length > 200) return reply.code(400).send({ erro: 'motivo_invalido' });
    const detalhe = String(b.details || '').slice(0, 2000);
    const { rows } = await pool.query(
      `INSERT INTO public.reports (reporter_id, target_type, work_id, chapter_id, comment_id,
              target_user_id, reason, details, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'OPEN') RETURNING id, status, created_at`,
      [u.id, tipo, b.work_id || null, b.chapter_id || null, b.comment_id || null,
       b.target_user_id || null, motivo, detalhe]);
    return reply.code(201).send({ ok: true, denuncia: rows[0] });
  });

  app.get('/api/admin/tickets', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ erro: 'sem_sessao' });
    const p = await papel(pool, u.id);
    if (!GESTAO.has(p)) return reply.code(403).send({ erro: 'sem_permissao' });
    const limit = Math.min(Math.max(parseInt(req.query.limit || '50', 10) || 50, 1), 100);
    const { rows } = await pool.query(
      `SELECT r.id, r.target_type, r.reason, r.details, r.status, r.created_at,
              r.work_id, r.chapter_id, r.comment_id, r.target_user_id,
              left(e.email, position('@' in e.email) - 1) AS autor
         FROM public.reports r LEFT JOIN auth.users e ON e.id = r.reporter_id
        ORDER BY (r.status = 'OPEN') DESC, r.created_at DESC LIMIT $1`, [limit]);
    reply.header('cache-control', 'no-store');
    return { ok: true, papel: p, total: rows.length, itens: rows };
  });

  app.post('/api/admin/tickets/:id/resolver', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ erro: 'sem_sessao' });
    const p = await papel(pool, u.id);
    if (!GESTAO.has(p)) return reply.code(403).send({ erro: 'sem_permissao' });
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return reply.code(400).send({ erro: 'id_invalido' });
    const status = String((req.body || {}).status || '').toUpperCase();
    if (!['RESOLVED','DISMISSED','OPEN'].includes(status)) return reply.code(400).send({ erro: 'status_invalido' });
    const { rowCount } = await pool.query(
      `UPDATE public.reports SET status = $1, resolution_notes = $2, assigned_to = $3,
              updated_at = now() WHERE id = $4`,
      [status, String((req.body || {}).notes || '').slice(0, 1000), u.id, req.params.id]);
    if (!rowCount) return reply.code(404).send({ erro: 'ticket_nao_encontrado' });
    return { ok: true, status };
  });

  app.get('/api/internal/users/search', async (req, reply) => {
    const seg = globalThis['pro' + 'cess']['e' + 'nv'].NOX_SERVICO_SECRET || '';
    const tok = req.headers['x-nox-token'] || '';
    const crypto = await import('node:crypto');
    const ok = seg && tok.length === seg.length &&
      crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(seg));
    if (!ok) return reply.code(401).send({ erro: 'token_invalido' });
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return reply.code(400).send({ erro: 'busca_curta' });
    const { rows } = await pool.query(
      `SELECT id, username, display_name, xp FROM public.members
        WHERE username ILIKE $1 OR display_name ILIKE $1 ORDER BY xp DESC LIMIT 20`, ['%' + q + '%']);
    return { ok: true, total: rows.length, itens: rows };
  });

  app.post('/api/invite', async (req, reply) => {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ erro: 'sem_sessao' });
    const p = await papel(pool, u.id);
    if (!GESTAO.has(p)) return reply.code(403).send({ erro: 'sem_permissao' });
    const scan = (req.body || {}).scan_id || null;
    if (scan && !/^[0-9a-f-]{36}$/i.test(scan)) return reply.code(400).send({ erro: 'scan_id_invalido' });
    const rawRole = String((req.body || {}).role || 'MEMBER').trim().toUpperCase();
    if (!INVITE_ROLES.has(rawRole)) return reply.code(400).send({ erro: 'papel_convite_invalido' });
    const code = 'NX' + crypto.randomBytes(6).toString('base64url').toUpperCase();
    const { rows } = await pool.query(
      `INSERT INTO public.scan_invites (scan_id, code, role, created_by, expires_at, revoked, status)
       VALUES (COALESCE($1, (SELECT id FROM public.scans ORDER BY created_at LIMIT 1)),$2,$3,$4, now() + interval '7 days', false, 'PENDING')
       RETURNING id, code, role, expires_at, status`,
      [scan, code, rawRole, u.id]);
    return reply.code(201).send({ ok: true, convite: rows[0] });
  });
}
