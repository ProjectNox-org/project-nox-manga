export default async function scanRoutes(app, pool) {
  app.get('/api/scan', async () => {
    const { rows } = await pool.query(
      `SELECT s.id, s.name, s.slug, s.status, s.is_official, s.description,
              (SELECT count(*) FROM scan_workflow_stages w WHERE w.scan_id = s.id) AS estagios,
              (SELECT count(*) FROM scan_production_chapters c WHERE c.scan_id = s.id) AS capitulos
         FROM scans s ORDER BY s.is_official DESC, s.name ASC`
    );
    return { ok: true, total: rows.length, itens: rows };
  });

  app.get('/api/scan/:slug', async (req, reply) => {
    const { rows } = await pool.query(
      `SELECT id, name, slug, status, description, website, discord, is_official,
              pause_uploads, emergency_mode, emergency_reason, status_reason
         FROM scans WHERE slug = $1 LIMIT 1`, [req.params.slug]
    );
    const scan = rows[0];
    if (!scan) return reply.code(404).send({ ok: false, erro: 'scan_nao_encontrado' });

    const estagios = (await pool.query(
      `SELECT slug, name, description, color, display_order, is_active, required
         FROM scan_workflow_stages WHERE scan_id = $1 ORDER BY display_order ASC`, [scan.id]
    )).rows;

    const capitulos = (await pool.query(
      `SELECT c.id, c.chapter_number, c.chapter_label, c.chapter_title, c.status,
              c.current_stage_slug, c.priority, c.updated_at,
              w.slug AS obra_slug, w.title AS obra_titulo
         FROM scan_production_chapters c
         LEFT JOIN works w ON w.id = c.work_id
        WHERE c.scan_id = $1
        ORDER BY c.updated_at DESC NULLS LAST LIMIT 200`, [scan.id]
    )).rows;

    return { ok: true, scan, estagios, capitulos, total_capitulos: capitulos.length };
  });
}
