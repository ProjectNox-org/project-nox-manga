import mediaRoutes, { flushPendingMediaWrites } from './media.js';
import { closeTelegramTransport } from './telegram-h2.js';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import pg from 'pg';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';

const { Pool } = pg;
const API_POOL_MAX = Math.max(2, Math.min(12, Number(process.env.PG_POOL_MAX || 6) || 6));
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: API_POOL_MAX, idleTimeoutMillis: 30000 });
const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'warn' } });
await app.register(cookie, { secret: process.env.COOKIE_SECRET });
await app.register(rateLimit, {
  global: true,
  max: 10000,
  timeWindow: '1 minute',
  keyGenerator: (req) => {
    const peer = String(req.ip || '').trim();
    const isLoopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1' || peer.startsWith('127.');
    if (isLoopback) {
      const cfIp = String(req.headers?.['cf-connecting-ip'] || '').split(',')[0].trim();
      if (cfIp) return cfIp;
    }
    return peer || 'desconhecido';
  },
});
await import('./seguranca.js').then((m) => m.default(app));

const COOKIE = 'nox-auth-token';
const SESSION_DAYS = 30;
const ok = (reply, data = {}) => reply.send({ ok: true, ...data });
// B-065/B-066/NOINDEX: legacy parallel auth, raw-visitor writes, and unauthenticated sitemap enumeration are off.
// Auth goes through SvelteKit; visitor writes use prefixed keys (B-059); sitemap enumeration is disabled for NOINDEX.
const LEGACY_OFF = new Set(['/api/auth/register', '/api/auth/confirm', '/api/auth/login', '/api/auth/reset/request', '/api/auth/reset/confirm',
  'POST /api/avaliacoes', 'DELETE /api/avaliacoes/:slug', 'POST /api/capitulos/:id/reacoes',
  'POST /api/chapters/:id/view', 'POST /api/works/:id/rating', 'DELETE /api/works/:id/rating',
  'GET /api/sitemap/dia']);
app.addHook('onRequest', async (req, reply) => {
  const url = req.routeOptions?.url;
  if (LEGACY_OFF.has(url) || LEGACY_OFF.has(`${req.method} ${url}`)) return reply.code(410).send({ ok: false, error: 'endpoint_desativado' });
});
const bad = (reply, code, msg) => reply.code(code).send({ ok: false, error: msg });

const token = () => randomBytes(32).toString('base64url');

async function userFromRequest(req) {
  const t = req.cookies[COOKIE];
  if (!t) return null;
  const { rows } = await pool.query(
    `select s.user_id, u.email, u.email_confirmed_at
       from public.api_session s join auth.users u on u.id = s.user_id
      where s.token = $1 and s.expires_at > now() limit 1`, [t]);
  return rows[0] || null;
}

app.get('/health', async (_req, reply) => {
  try {
    await pool.query('select 1');
    return { ok: true };
  } catch {
    return reply.code(503).send({ ok: false });
  }
});
app.get('/api/health', async (_req, reply) => {
  try {
    await pool.query('select 1');
    return { ok: true };
  } catch {
    return reply.code(503).send({ ok: false });
  }
});


// cadastro: senha bcrypt via pgcrypto, conta nasce não confirmada
app.post('/api/auth/register', async (req, reply) => {
  const { email, password } = req.body || {};
  if (!email || !password || String(password).length < 8) return bad(reply, 400, 'email e senha (min 8) obrigatorios');
  const mail = String(email).trim().toLowerCase();
  const client = await pool.connect();
  try {
    await client.query('begin');
    const ins = await client.query(
      `insert into auth.users (id, email, encrypted_password, email_confirmed_at)
       values (gen_random_uuid(), $1, crypt($2, gen_salt('bf', 10)), null)
       on conflict (email) do nothing returning id`, [mail, String(password)]);
    if (!ins.rowCount) { await client.query('rollback'); return bad(reply, 409, 'email ja cadastrado'); }
    const v = token();
    await client.query(
      `insert into public.verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
       values ($1, $2, $3, now() + interval '24 hours', now(), now())`,
      [randomUUID(), 'confirm:' + mail, v]);
    await client.query('commit');
    req.log.info({ email: mail }, 'registro criado');
    return ok(reply, { message: 'conta criada; confirme o e-mail' });
  } catch (e) { await client.query('rollback'); req.log.error(e); return bad(reply, 500, 'falha no cadastro'); }
  finally { client.release(); }
});

app.post('/api/auth/confirm', async (req, reply) => {
  const { token: v } = req.body || {};
  if (!v) return bad(reply, 400, 'token obrigatorio');
  const { rows } = await pool.query(
    `select id, identifier from public.verification where value = $1 and "expiresAt" > now() limit 1`, [v]);
  if (!rows.length) return bad(reply, 400, 'token invalido ou expirado');
  const mail = rows[0].identifier.replace(/^confirm:/, '');
  await pool.query('update auth.users set email_confirmed_at = now(), updated_at = now() where lower(email) = $1', [mail]);
  await pool.query('delete from public.verification where id = $1', [rows[0].id]);
  return ok(reply, { message: 'e-mail confirmado', email: mail });
});

app.post('/api/auth/login', async (req, reply) => {
  const { email, password } = req.body || {};
  if (!email || !password) return bad(reply, 400, 'credenciais obrigatorias');
  const { rows } = await pool.query(
    `select id, email, email_confirmed_at,
            coalesce(encrypted_password <> '' and encrypted_password = crypt($2, encrypted_password), false) as matched
       from auth.users where lower(email) = lower($1) limit 1`, [String(email).trim(), String(password)]);
  const u = rows[0];
  if (!u || !u.matched) return bad(reply, 401, 'credenciais invalidas');
  if (!u.email_confirmed_at) return bad(reply, 403, 'confirme seu e-mail antes de entrar');
  const t = token();
  await pool.query(
    `insert into public.api_session (user_id, token, expires_at, ip, user_agent)
     values ($1, $2, now() + interval '${SESSION_DAYS} days', $3, $4)`,
    [u.id, t, req.ip, String(req.headers['user-agent'] || '').slice(0, 200)]);
  reply.setCookie(COOKIE, t, { httpOnly: true, sameSite: 'lax', secure: String(req.headers['x-forwarded-proto']||'') === 'https', path: '/', maxAge: SESSION_DAYS * 86400 });
  return ok(reply, { user: { id: u.id, email: u.email } });
});

app.get('/api/auth/me', async (req, reply) => {
  const u = await userFromRequest(req);
  return u ? ok(reply, { user: { id: u.user_id, email: u.email } }) : bad(reply, 401, 'nao autenticado');
});

app.post('/api/auth/logout', async (req, reply) => {
  const t = req.cookies[COOKIE];
  if (t) await pool.query('delete from public.api_session where token = $1', [t]).catch(() => {});
  reply.clearCookie(COOKIE, { path: '/' });
  return ok(reply, { message: 'sessao encerrada' });
});

app.post('/api/auth/reset/request', async (req, reply) => {
  const { email } = req.body || {};
  if (!email) return bad(reply, 400, 'email obrigatorio');
  const mail = String(email).trim().toLowerCase();
  const { rows } = await pool.query('select id from auth.users where lower(email) = $1 limit 1', [mail]);
  if (!rows.length) return ok(reply, { message: 'se o e-mail existir, enviaremos instrucoes' });
  const v = token();
  await pool.query(
    `insert into public.verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     values ($1, $2, $3, now() + interval '1 hour', now(), now())`, [randomUUID(), 'reset:' + mail, v]);
  return ok(reply, { message: 'se o e-mail existir, enviaremos instrucoes' });
});

app.post('/api/auth/reset/confirm', async (req, reply) => {
  const { token: v, password } = req.body || {};
  if (!v || !password || String(password).length < 8) return bad(reply, 400, 'token e senha (min 8) obrigatorios');
  const { rows } = await pool.query(
    `select id, identifier from public.verification where value = $1 and identifier like 'reset:%' and "expiresAt" > now() limit 1`, [v]);
  if (!rows.length) return bad(reply, 400, 'token invalido ou expirado');
  const mail = rows[0].identifier.slice(6);
  await pool.query(`update auth.users set encrypted_password = crypt($1, gen_salt('bf', 10)), updated_at = now() where lower(email) = $2`, [String(password), mail]);
  await pool.query('delete from public.verification where id = $1', [rows[0].id]);
  await pool.query(`delete from public.api_session where user_id in (select id from auth.users where lower(email) = $1)`, [mail]);
  return ok(reply, { message: 'senha alterada; faca login novamente' });
});

// resiliencia: falha de rede externa (Telegram etc.) nao pode derrubar a API
process.on('unhandledRejection', (e) => { console.error('[unhandledRejection]', e && e.message ? e.message : e); });
process.on('uncaughtException', (e) => { console.error('[uncaughtException FATAL]', e && e.stack ? e.stack : e); setTimeout(() => process.exit(1), 200); });
app.setErrorHandler((err, req, reply) => { req.log.error(err); const c = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500; reply.code(c).send({ ok: false, error: c === 500 ? 'erro interno' : 'requisicao_invalida' }); });

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { closeTelegramTransport(); await flushPendingMediaWrites(); await app.close(); await pool.end(); process.exit(0); });

  await import('./comments.js').then((m) => m.default(app, pool));
  await import('./perfil.js').then((m) => m.default(app, pool));
await import('./scan2.js').then((m) => m.default(app, pool));
  await import('./admin2.js').then((m) => m.default(app, pool));
  await import('./admin3.js').then((m) => m.default(app, pool));
await import('./sitemap.js').then((m) => m.default(app, pool));
    await import('./compat.js').then((m) => m.default(app, pool));
  await import('./catalog.js').then((m) => m.default(app, pool));
  await import('./legado.js').then((m) => m.default(app, pool));
  await import('./denuncia.js').then((m) => m.default(app, pool));
    await import('./upload.js').then((m) => m.default(app, pool));
await import('./social2.js').then((m) => m.default(app, pool));
  await import('./inst.js').then((m) => m.default(app, pool));
  await import('./servico.js').then((m) => m.default(app, pool));
  await import('./scan.js').then((m) => m.default(app, pool));
  await import('./admin.js').then((m) => m.default(app, pool));
  await import('./ranking.js').then((m) => m.default(app, pool));
    await import('./conquistas.js').then((m) => m.default(app, pool));
  await import('./loja.js').then((m) => m.default(app, pool));
  await import('./mihon.js').then((m) => m.default(app, pool));
await import('./bib.js').then((m) => m.default(app, pool));
  await import('./social.js').then((m) => m.default(app, pool));
await mediaRoutes(app, { pool });
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT || 3000) });
