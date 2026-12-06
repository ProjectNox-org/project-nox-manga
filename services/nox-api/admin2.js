
const SECOES = {
  gestao: async (q) => ([
    ['Usuários', (await q(`SELECT count(*) n FROM auth.users`)).rows[0].n],
    ['Perfis', (await q(`SELECT count(*) n FROM public.members`)).rows[0].n],
    ['Obras', (await q(`SELECT count(*) n FROM public.works`)).rows[0].n],
    ['Capítulos', (await q(`SELECT count(*) n FROM public.chapters`)).rows[0].n],
    ['Comentários', (await q(`SELECT count(*) n FROM public.comments WHERE removed = false`)).rows[0].n],
    ['Avaliações', (await q(`SELECT count(*) n FROM public.work_ratings`)).rows[0].n],
    ['Notificações', (await q(`SELECT count(*) n FROM public.notifications`)).rows[0].n],
    ['Denúncias abertas', (await q(`SELECT count(*) n FROM public.reports WHERE status = 'OPEN'`)).rows[0].n],
  ]),
  health: async (q) => {
    const r = (await q(`SELECT version() v, now() agora,
      (SELECT count(*) FROM pg_stat_activity) conns,
      pg_size_pretty(pg_database_size('nox')) tamanho`)).rows[0];
    return [['PostgreSQL', r.v.split(' ').slice(0,2).join(' ')], ['Agora', r.agora], ['Conexões', r.conns], ['Banco nox', r.tamanho]];
  },
  importer: async (q) => ([
    ['Tarefas', (await q(`SELECT count(*) n FROM public.importer_lite_tasks`)).rows[0].n],
    ['Uploads', (await q(`SELECT count(*) n FROM public.importer_lite_uploads`)).rows[0].n],
    ['Capítulos lite', (await q(`SELECT count(*) n FROM public.importer_lite_chapters`)).rows[0].n],
    ['Fontes por capítulo', (await q(`SELECT count(*) n FROM public.importer_lite_chapter_sources`)).rows[0].n],
    ['Mapeamentos', (await q(`SELECT count(*) n FROM public.importer_chapter_mappings`)).rows[0].n],
  ]),
};
export default async function admin2Routes(app, pool) {
  function papelDe(rows) { return rows[0] && !rows[0].suspended ? rows[0].role : null; }
  async function usuario(req) {
    const t = req.cookies && req.cookies['nox-auth-token'];
    if (!t) return null;
    const r = await pool.query(`SELECT u.id, u.email, ar.role, ar.suspended
      FROM public.api_session s JOIN auth.users u ON u.id = s.user_id
      LEFT JOIN public.access_roles ar ON ar.user_id = u.id
      WHERE s.token = $1 AND s.expires_at > now() LIMIT 1`, [t]);
    if (!r.rows[0]) return null;
    r.rows[0].papel = papelDe(r.rows);
    return r.rows[0];
  }
  const GESTAO = new Set(['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR', 'GERENTE']);
  const ADMIN_ONLY_SECOES = new Set(['health', 'staff', 'gestao']);
  const MODERATOR_SECOES = new Set(['reports']);

  app.get('/api/admin/secao/:secao', async (req, reply) => {
    const u = await usuario(req);
    if (!u) return reply.code(401).send({ erro: 'nao_autenticado' });
    if (!u.papel || !GESTAO.has(u.papel)) return reply.code(403).send({ erro: 'sem_permissao' });
    const secao = String(req.params.secao || '');
    if (ADMIN_ONLY_SECOES.has(secao) && u.papel !== 'ADMIN') {
      return reply.code(403).send({ erro: 'sem_permissao' });
    }
    if (MODERATOR_SECOES.has(secao) && !['ADMIN', 'MODERATOR'].includes(u.papel)) {
      return reply.code(403).send({ erro: 'sem_permissao' });
    }
    const q = (sql, p) => pool.query(sql, p);
    const tabs = {
      obras: async () => ({ cols: ['slug','titulo','status','views'], rows: (await q(`SELECT slug, title, status, views_total FROM public.works ORDER BY views_total DESC NULLS LAST LIMIT 15`)).rows.map(r => [r.slug, r.title, r.status, r.views_total]) }),
      loja: async () => ({ cols: ['id','nome','tipo','preço XP','ativo'], rows: (await q(`SELECT id, name, kind, price_xp, is_active FROM public.shop_items ORDER BY order_index NULLS LAST LIMIT 20`)).rows.map(r => [r.id, r.name, r.kind, r.price_xp, r.is_active]) }),
      rankings: async () => ({ cols: ['posição','usuário','XP'], rows: (await q(`SELECT username, display_name, xp FROM public.members WHERE xp > 0 ORDER BY xp DESC LIMIT 10`)).rows.map((r,i) => [i+1, r.display_name || r.username, r.xp]) }),
      reports: async () => ({ cols: ['tipo','motivo','status','criado'], rows: (await q(`SELECT target_type, reason, status, created_at FROM public.reports ORDER BY created_at DESC LIMIT 20`)).rows.map(r => [r.target_type, r.reason, r.status, r.created_at]) }),
      scans: async () => ({ cols: ['slug','nome','status','oficial'], rows: (await q(`SELECT slug, name, status, is_official FROM public.scans ORDER BY created_at LIMIT 20`)).rows.map(r => [r.slug, r.name, r.status, r.is_official]) }),
      staff: async () => ({ cols: ['papel','suspenso'], rows: (await q(`SELECT role, suspended FROM public.access_roles ORDER BY role LIMIT 20`)).rows.map(r => [r.role, r.suspended]) }),
      tags: async () => ({ cols: ['tag','obras'], rows: (await q(`SELECT t.name, count(*) n FROM public.tags t JOIN public.work_tags wt ON wt.tag_id = t.id GROUP BY t.name ORDER BY n DESC LIMIT 20`)).rows.map(r => [r.name, r.n]) }),
    };
    try {
      if (Object.hasOwn(tabs, secao)) return { ok: true, secao, ...(await tabs[secao]()) };
      const fn = Object.hasOwn(SECOES, secao) ? SECOES[secao] : null;
      if (!fn) return reply.code(404).send({ erro: 'secao_desconhecida' });
      return { ok: true, secao, cols: ['métrica','valor'], rows: await fn(q) };
    } catch {
      return reply.code(500).send({ erro: 'erro_interno' });
    }
  });
}
