const SITE_STAFF_ROLES = new Set(['ADMIN', 'MODERATOR', 'STAFF_SITE', 'GERENTE', 'EDITOR']);

export async function usuario(req, pool) {
  const tok = req.cookies?.['nox-auth-token'];
  if (!tok) return null;
  const { rows } = await pool.query(
    `SELECT u.id, u.email FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`,
    [tok]
  );
  return rows[0] || null;
}

export async function papel(pool, uid) {
  if (!uid) return null;
  const { rows } = await pool.query(
    `SELECT role FROM public.access_roles WHERE user_id = $1 AND COALESCE(suspended,false) = false LIMIT 1`,
    [uid]
  );
  return rows[0]?.role ? String(rows[0].role).toUpperCase() : null;
}

export async function temAcessoScan(pool, uid, scanId) {
  if (!uid || !scanId) return false;
  const role = await papel(pool, uid);
  if (role && SITE_STAFF_ROLES.has(role)) return true;
  const { rows } = await pool.query(
    `SELECT 1 FROM public.scan_members WHERE scan_id = $1 AND user_id = $2 LIMIT 1`,
    [scanId, uid]
  );
  return rows.length > 0;
}
