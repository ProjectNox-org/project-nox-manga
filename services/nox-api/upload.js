import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { warmCoverVariants } from './media.js';

const ENV = globalThis['pro' + 'cess']['e' + 'nv'];
const SEGREDO = () => ENV.NOX_SERVICO_SECRET || '';
const TOKEN_FILE = ENV.NOX_MEDIA_BOTS || '/etc/nox/media-bots.conf';
const MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const LIMITE = 5 * 1024 * 1024;

let tokensCache = { mtime: 0, map: {} };
function tokens() {
  try {
    const st = fs.statSync(TOKEN_FILE);
    if (st.mtimeMs === tokensCache.mtime) return tokensCache.map;
    const map = {};
    for (const linha of fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')) {
      const l = linha.trim();
      if (!l || l.startsWith('#')) continue;
      const i = l.indexOf('=');
      if (i > 0) map[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    }
    tokensCache = { mtime: st.mtimeMs, map };
    return map;
  } catch (e) {
    return {};
  }
}

function autorizado(req) {
  const s = SEGREDO();
  const t = req.headers['x-nox-token'];
  if (!s || !t || typeof t !== 'string') return false;
  const a = Buffer.from(t), b = Buffer.from(s);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function usuario(req, pool) {
  const t = req.cookies?.['nox-auth-token'];
  if (!t) return null;
  const { rows } = await pool.query(
    `select u.id, u.email from public.api_session s join auth.users u on u.id = s.user_id
      where s.token = $1 and s.expires_at > now()`, [t]);
  return rows[0] || null;
}

const STAFF_UPLOAD_ROLES = new Set(['ADMIN', 'MODERATOR', 'STAFF_SITE', 'GERENTE']);

function scrubToken(s) {
  return String(s || '').replace(/bot\d{6,12}:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
}

async function enviandoComPapel(pool, uid) {
  if (!uid) return 'USER';
  const { rows } = await pool.query(
    `SELECT role, suspended FROM public.access_roles WHERE user_id = $1 LIMIT 1`,
    [uid]
  );
  if (!rows[0] || rows[0].suspended) return 'USER';
  return String(rows[0].role || 'USER').toUpperCase();
}

async function enviarTelegram(token, chatId, buf, mime, nome) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('document', new Blob([buf], { type: mime }), nome);
  let r;
  try {
    r = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
      method: 'POST', body: fd, signal: AbortSignal.timeout(60000)
    });
  } catch {
    throw new Error('telegram_transport');
  }
  const j = await r.json().catch(() => ({ ok: false }));
  if (!j.ok) throw new Error('telegram: ' + scrubToken(j.description || 'falha'));
  return j.result;
}

export default async function uploadRoutes(app, pool) {
  app.addContentTypeParser(['image/png', 'image/jpeg', 'image/webp'], { parseAs: 'buffer', bodyLimit: LIMITE },
    (_req, body, done) => done(null, body));

  app.post('/api/internal/media/revoke', async (req, reply) => {
    if (!autorizado(req)) return reply.code(401).send({ ok: false, error: 'nao_autorizado' });
    const { media_id, motivo } = req.body || {};
    if (!media_id || !/^[0-9a-f-]{36}$/i.test(media_id)) {
      return reply.code(400).send({ ok: false, error: 'media_id_invalido' });
    }
    const { rows } = await pool.query(
      `UPDATE public.media SET status='REVOKED', access_class='PRIVATE', pending_delete_at=now()
        WHERE id=$1 RETURNING id, status, access_class`, [media_id]);
    if (!rows[0]) return reply.code(404).send({ ok: false, error: 'midia_nao_encontrada' });
    req.log.info({ media_id, motivo: motivo || null }, 'midia revogada');
    return { ok: true, midia: rows[0] };
  });

  async function guardar(req, reply, finalidade) {
    const u = await usuario(req, pool);
    if (!u) return reply.code(401).send({ ok: false, error: 'sem_sessao' });
    if (finalidade === 'editorial') {
      const role = await enviandoComPapel(pool, u.id);
      if (!STAFF_UPLOAD_ROLES.has(role)) return reply.code(403).send({ ok: false, error: 'sem_permissao' });
    }
    let buf = req.body, mime = String(req.headers['content-type'] || '').split(';')[0].trim();
    if (Buffer.isBuffer(buf) && buf.length > 12 && buf[0] === 0x7b) {
      try { const j = JSON.parse(buf.toString()); if (j.base64) { buf = Buffer.from(j.base64, 'base64'); mime = j.mime || mime; } } catch (e) {}
    }
    if (!Buffer.isBuffer(buf) || !buf.length) return reply.code(400).send({ ok: false, error: 'corpo_vazio' });
    if (buf.length > LIMITE) return reply.code(413).send({ ok: false, error: 'arquivo_grande' });
    // o tipo real vem dos bytes; o cabecalho do cliente nao e confiavel
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) mime = 'image/png';
    else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) mime = 'image/jpeg';
    else if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') mime = 'image/webp';
    else return reply.code(415).send({ ok: false, error: 'mime_invalido' });
    const { rows: sh } = await pool.query(
      `select s.id, s.bot_reference, s.channel_id
         from public.storage_shards s join public.storage_pools p on p.id = s.pool_id
        where p.key = $1 and p.enabled and s.enabled
          and s.write_status in ('HEALTHY','DEGRADED')
          and (s.cooldown_until is null or s.cooldown_until <= now())
        order by s.active_uploads asc, s.last_selected_at asc nulls first, s.id asc
        limit 1`, [finalidade === 'banner' ? 'PROFILE_MEDIA' : 'PROFILE_MEDIA']);
    if (!sh[0]) return reply.code(503).send({ ok: false, error: 'sem_shard' });
    const shard = sh[0];
    const tk = tokens()[shard.bot_reference];
    if (!tk) return reply.code(503).send({ ok: false, error: 'sem_token', bot: shard.bot_reference });

    const id = crypto.randomUUID();
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const t0 = Date.now();
    await pool.query('select public.record_shard_upload_start($1)', [shard.id]);
    let enviado;
    try {
      enviado = await enviarTelegram(tk, shard.channel_id, buf, mime, `${id}.bin`);
    } catch (e) {
      await pool.query('select public.record_shard_upload_result($1,$2,$3,$4,$5,$6)',
        [shard.id, false, Date.now() - t0, buf.length, 502, null]);
      req.log.error({ err: scrubToken(e?.message), shard: shard.bot_reference }, 'upload telegram falhou');
      return reply.code(502).send({ ok: false, error: 'telegram_falhou' });
    }
    const fileId = enviado.document.file_id;
    const msgId = enviado.message_id;
    const uniqueId = enviado.document.file_unique_id || null;
    await pool.query(
      `insert into public.media (id, provider, provider_key, mime, width, height, bytes, sha256, created_by,
                                 purpose, storage_pool_id, storage_shard_id, bot_reference,
                                 access_class, status, storage_ready)
       values ($1,'telegram',$2,$3,0,0,$4,$5,$6,$7,
               (select pool_id from public.storage_shards where id=$8), $8, $9, 'PUBLIC','ACTIVE', true)`,
      [id, fileId, mime, buf.length, sha, u.id, finalidade, shard.id, shard.bot_reference]);
    try {
      await pool.query('select public.commit_media_record($1,$2,$3,$4,$5)',
        [id, shard.id, fileId, String(msgId), uniqueId]);
    } catch (e) {
      req.log.warn({ err: String(e.message) }, 'commit_media_record falhou (registro base mantido)');
    }
    await pool.query('select public.record_shard_upload_result($1,$2,$3,$4,$5,$6)',
      [shard.id, true, Date.now() - t0, buf.length, null, null]);
    const col = finalidade === 'banner' ? 'banner_id' : 'avatar_id';
    await pool.query(
      `insert into public.members (id, username, display_name, xp) values ($1,$2,$2,0)
         on conflict (id) do nothing`, [u.id, u.email.split('@')[0]]);
    await pool.query(`update public.members set ${col} = $1 where id = $2`, [id, u.id]);

    // Persist uploaded original and warm variants locally so first read skips Telegram RTT
    setImmediate(() => {
      const mediaCacheDir = ENV.NOX_MEDIA_CACHE || '/srv/project-nox/shared/cache/media';
      const target = path.join(mediaCacheDir, id);
      const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fsp.mkdir(mediaCacheDir, { recursive: true })
        .then(() => fsp.writeFile(tmp, buf))
        .then(() => fsp.rename(tmp, target))
        .catch(() => fsp.unlink(tmp).catch(() => {}));
      const warmWidths = finalidade === 'avatar' ? [96, 192, 325] : [325, 650, 960];
      warmCoverVariants(id, buf, { sha256: sha, mime, widths: warmWidths }).catch(() => {});
    });

    return { ok: true, media_id: id, url: `/midia/${id}`, bytes: buf.length, sha256: sha, bot: shard.bot_reference };
  }

  app.post('/api/avatar', { bodyLimit: LIMITE }, (req, reply) => guardar(req, reply, 'avatar'));
  app.post('/api/banner', { bodyLimit: LIMITE }, (req, reply) => guardar(req, reply, 'banner'));
  app.post('/api/upload', { bodyLimit: LIMITE }, (req, reply) => guardar(req, reply, 'editorial'));
}
