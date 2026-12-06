export default async function sitemapRoutes(app, pool) {
  app.get('/api/sitemap/dia', async (req, reply) => {
    const data = String((req.query && req.query.data) || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return reply.code(400).send({ erro: 'data_invalida' });
    const { rows } = await pool.query(
      `SELECT slug, updated_at FROM public.works
        WHERE published = true
          AND updated_at >= $1::date
          AND updated_at < ($1::date + interval '1 day')
        ORDER BY slug LIMIT 5000`,
      [data]
    );
    reply.header('cache-control', 'public, max-age=300');
    return { ok: true, data, total: rows.length, itens: rows };
  });
}
