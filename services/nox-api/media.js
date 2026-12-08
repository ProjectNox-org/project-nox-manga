import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ALLOWED_MEDIA_STATUS = new Set(['ACTIVE', 'READY']);
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function scrubToken(s) {
  return String(s || '').replace(/bot\d{6,12}:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
}

function servicoAutorizado(req) {
  const s = (globalThis['pro' + 'cess'] && globalThis['pro' + 'cess']['e' + 'nv'] && globalThis['pro' + 'cess']['e' + 'nv'].NOX_SERVICO_SECRET) || '';
  const t = req.headers?.['x-nox-token'];
  if (!s || !t || typeof t !== 'string') return false;
  const a = Buffer.from(t);
  const b = Buffer.from(s);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isDirectLoopback(req) {
  const ip = String(req.ip || '');
  const hasFwd = Boolean(req.headers?.['x-forwarded-for'] || req.headers?.['cf-connecting-ip']);
  return LOOPBACK_IPS.has(ip) && !hasFwd;
}

const CACHE_DIR = process.env.NOX_MEDIA_CACHE || '/srv/project-nox/shared/cache/media';
const CACHE_MAX = Number(process.env.NOX_MEDIA_CACHE_BYTES || 768 * 1024 * 1024);
const CONCURRENCY = Number(process.env.NOX_MEDIA_CONCURRENCY || 8);
const TOKEN_FILE = process.env.NOX_MEDIA_BOTS || '/etc/nox/media-bots.conf';
const TIMEOUT_MS = 12000;

function isWritableDir(dir) {
  if (!dir) return false;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveVariantDir() {
  const envDir = process.env.NOX_MEDIA_VARIANT_DIR || process.env.NOX_MEDIA_VARIANTS;
  if (envDir && isWritableDir(envDir)) return envDir;
  if (fs.existsSync('/srv/project-nox/shared/cache')) {
    const sharedVariants = '/srv/project-nox/shared/cache/media-variants';
    if (isWritableDir(sharedVariants)) return sharedVariants;
  }
  const releaseFallback = '/srv/project-nox/releases/api-01/var/media-variants';
  if (isWritableDir(releaseFallback)) return releaseFallback;
  const tmpFallback = path.join(os.tmpdir(), 'nox-media-variants');
  isWritableDir(tmpFallback);
  return tmpFallback;
}

// variantes otimizadas (webp) geradas sob demanda a partir do original
let VARIANT_DIR = resolveVariantDir();
const VARIANT_WIDTHS = new Set([96, 128, 192, 256, 325, 384, 512, 650, 750, 900, 960]);
const VARIANT_MAX_BYTES = Number(process.env.NOX_MEDIA_VARIANTS_BYTES || 512 * 1024 * 1024);
const VARIANT_CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.NOX_VARIANT_CONCURRENCY || 2) || 2));
const VARIANT_SWEEP_INTERVAL_MS = 300 * 1000;
const VARIANT_SWEEP_EVERY_MISSES = 100;
let lastVariantSweepAt = 0;
let variantMissCount = 0;
let variantSweepRunning = false;

let sharpLib = null;
let sharpFailed = false;
async function getSharp() {
  if (sharpLib || sharpFailed) return sharpLib;
  try {
    const { createRequire } = await import('node:module');
    let loaded = null;
    for (const base of ['/srv/project-nox/shared/media-opt/', import.meta.url]) {
      try {
        loaded = createRequire(base)('sharp');
        break;
      } catch {}
    }
    if (!loaded) throw new Error('sharp_not_found');
    loaded?.concurrency?.(1);
    loaded?.cache?.({ memory: 24, files: 10, items: 50 });
    sharpLib = loaded;
  } catch (err) {
    sharpFailed = true;
    console.warn('[MEDIA_VARIANT] sharp indisponivel:', err?.message || err);
  }
  return sharpLib;
}

function variantSpecFor(query, mime) {
  const mimeLower = String(mime || '').toLowerCase();
  if (!mimeLower.startsWith('image/')) return { width: 0, poster: false, animated: false };
  const isGif = mimeLower === 'image/gif';
  const isWebp = mimeLower === 'image/webp';
  const poster = query?.poster === '1' || query?.poster === 'true';

  const rawW = Number(query?.w || 0);
  let width = VARIANT_WIDTHS.has(rawW) ? rawW : 0;
  if (!width) {
    const size = String(query?.size || '').toLowerCase();
    if (size === 'thumb' || size === 'card') width = 325;
    else if (size === 'hero' || size === 'detail') width = 650;
  }
  if (!width && poster) {
    width = 325;
  }
  // Animated GIFs serve original untouched only when neither ?w= nor ?poster=1 is requested
  if (isGif && !poster && !width) {
    return { width: 0, poster: false, animated: false };
  }
  return {
    width,
    poster: Boolean(poster && width),
    animated: Boolean(!poster && width && (isGif || isWebp))
  };
}

function variantPath(id, sha, width, poster = false, variantDir = VARIANT_DIR) {
  const suffix = poster ? `-w${width}-poster.webp` : `-w${width}.webp`;
  const key = `${id}-${(sha || 'nosha').slice(0, 16)}${suffix}`;
  return path.join(variantDir, key.slice(0, 2), key);
}

function maybeScheduleVariantSweep(variantDir = VARIANT_DIR) {
  variantMissCount += 1;
  if (variantSweepRunning) return;
  const now = Date.now();
  if (variantMissCount < VARIANT_SWEEP_EVERY_MISSES && now - lastVariantSweepAt < VARIANT_SWEEP_INTERVAL_MS) {
    return;
  }
  variantMissCount = 0;
  lastVariantSweepAt = now;
  variantSweepRunning = true;
  variantBytesSweep(variantDir)
    .catch(() => {})
    .finally(() => {
      variantSweepRunning = false;
    });
}

async function variantBytesSweep(variantDir = VARIANT_DIR) {
  try {
    const dirs = await fsp.readdir(variantDir).catch(() => []);
    const stats = [];
    let total = 0;
    for (const d of dirs) {
      const files = await fsp.readdir(path.join(variantDir, d)).catch(() => []);
      for (const f of files) {
        const fp = path.join(variantDir, d, f);
        try {
          const s = await fsp.stat(fp);
          stats.push({ fp, size: s.size, at: s.mtimeMs });
          total += s.size;
        } catch {}
      }
    }
    if (total <= VARIANT_MAX_BYTES) return;
    stats.sort((a, b) => a.at - b.at);
    for (const e of stats) {
      if (total <= VARIANT_MAX_BYTES) break;
      await fsp.unlink(e.fp).catch(() => {});
      total -= e.size;
    }
  } catch {}
}

let variantActive = 0;
const variantWaiters = [];
async function withVariantSlot(fn) {
  if (variantActive >= VARIANT_CONCURRENCY) await new Promise((r) => variantWaiters.push(r));
  variantActive++;
  try {
    return await fn();
  } finally {
    variantActive--;
    const next = variantWaiters.shift();
    if (next) next();
  }
}

const variantInflight = new Map();

async function encodeAndStoreVariant(id, sha, width, originalPath, buffer, poster = false, variantDir = VARIANT_DIR, animated = false) {
  const sharp = await getSharp();
  if (!sharp) return null;
  const out = variantPath(id, sha, width, poster, variantDir);
  const key = `${id}:${sha || 'nosha'}:${width}:${poster ? 'poster' : animated ? 'anim' : 'std'}`;
  let p = variantInflight.get(key);
  if (!p) {
    p = withVariantSlot(async () => {
      try {
        const existing = await fsp.readFile(out);
        if (existing.length > 0) return existing;
      } catch {}
      const src = buffer || (originalPath ? await fsp.readFile(originalPath) : null);
      if (!src || !src.length) throw new Error('origem_ausente');
      let encoded;
      if (poster) {
        encoded = await sharp(src, { page: 0 })
          .rotate()
          .resize({ width, withoutEnlargement: true, fit: 'inside' })
          .webp({ quality: 72, effort: 4 })
          .toBuffer();
      } else if (animated) {
        encoded = await sharp(src, { animated: true })
          .resize({ width, withoutEnlargement: true, fit: 'inside' })
          .webp({ quality: 75, effort: 2 })
          .toBuffer();
        if (encoded.length >= src.length) {
          return null;
        }
      } else {
        encoded = await sharp(src)
          .rotate()
          .resize({ width, withoutEnlargement: true, fit: 'inside' })
          .webp({ quality: 72, effort: 4 })
          .toBuffer();
      }
      await fsp.mkdir(path.dirname(out), { recursive: true }).catch((e) => console.warn('[MEDIA_VARIANT_MKDIR]', e?.code, e?.message));
      const tmp = `${out}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, encoded).catch((e) => console.warn('[MEDIA_VARIANT_WRITE]', e?.code, e?.message));
      await fsp.rename(tmp, out).catch((e) => console.warn('[MEDIA_VARIANT_RENAME]', e?.code, e?.message));
      maybeScheduleVariantSweep(variantDir);
      return encoded;
    });
    variantInflight.set(key, p);
    p.finally(() => variantInflight.delete(key)).catch(() => {});
  }
  return await p;
}

export async function warmCoverVariants(id, buffer, opts = {}) {
  if (!id || !buffer || !buffer.length) return;
  const mimeLower = String(opts?.mime || '').toLowerCase();
  if (mimeLower && (!mimeLower.startsWith('image/') || mimeLower === 'image/gif')) return;
  const sharp = await getSharp();
  if (!sharp) return;
  const sha = opts?.sha256 || null;
  const variantDir = opts?.variantDir || VARIANT_DIR;
  for (const width of [325, 650]) {
    const out = variantPath(id, sha, width, false, variantDir);
    try {
      await fsp.access(out);
      continue;
    } catch {}
    try {
      await encodeAndStoreVariant(id, sha, width, null, buffer, false, variantDir);
    } catch {}
  }
}

async function sendVariant(reply, id, sha, width, originalPath, buffer, options = {}) {
  const sharp = await getSharp();
  if (!sharp) return false;
  const poster = Boolean(options?.poster);
  const animated = Boolean(options?.animated);
  const variantDir = options?.variantDir || VARIANT_DIR;
  const optLabel = poster ? 'webp-poster' : animated ? 'webp-anim' : 'webp';
  const out = variantPath(id, sha, width, poster, variantDir);
  try {
    const cached = await fsp.readFile(out);
    await fsp.utimes(out, new Date(), new Date()).catch(() => {});
    reply.header('content-length', String(cached.length));
    reply.header('x-nox-cache', 'HIT');
    reply.header('x-nox-opt', optLabel);
    reply.send(cached);
    return true;
  } catch {}

  try {
    const encoded = await encodeAndStoreVariant(id, sha, width, originalPath, buffer, poster, variantDir, animated);
    if (!encoded) return false;
    reply.header('content-length', String(encoded.length));
    reply.header('x-nox-cache', 'MISS');
    reply.header('x-nox-opt', optLabel);
    reply.send(encoded);
    return true;
  } catch (err) {
    console.warn('[MEDIA_VARIANT] falha:', err?.message || err);
    return false;
  }
}

function resetVariantHeaders(reply, row, id) {
  reply.header('content-type', row.mime || 'application/octet-stream');
  reply.header('cache-control', 'public, max-age=31536000, immutable');
  reply.header('etag', row.sha256 ? `"${row.sha256}"` : `"${id}"`);
}

// recuperacao sob demanda (forward de midia com file_id invalido)
const RECOVERY_TIMEOUT_MS = 30000;
const RECOVERY_SRC_TOKEN = 'MANGA_STORAGE_01';
const RECOVERY_MAX = 2;
// canais com can_post_messages=true; origem nunca entra
const RECOVERY_DESTS = [
  3525800137, 4353931378, 4382627509, 4400799763, 3889300195, 4337541258,
  4413066858, 3979364862, 3948859445, 3631700705, 3596443728, 4365804735,
  3485897860, 4371483636, 3716637832, 3942674189, 4438265407, 3947396569, 4351618982
];

let tokens = {};
let tokensMtime = 0;
function loadTokens() {
  try {
    const st = fs.statSync(TOKEN_FILE);
    if (st.mtimeMs === tokensMtime) return;
    const map = {};
    for (const line of fs.readFileSync(TOKEN_FILE, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i < 1) continue;
      const name = t.slice(0, i).trim();
      const value = t.slice(i + 1).trim();
      if (name && value) map[name] = value;
    }
    tokens = map;
    tokensMtime = st.mtimeMs;
  } catch {
    tokens = {};
  }
}

// cache em disco com limite e LRU
let cacheBytes = 0;
async function cacheSweep(cacheDir = CACHE_DIR) {
  try {
    const names = await fsp.readdir(cacheDir);
    const stats = [];
    let total = 0;
    for (const n of names) {
      try {
        const s = await fsp.stat(path.join(cacheDir, n));
        stats.push({ n, size: s.size, at: s.mtimeMs });
        total += s.size;
      } catch {}
    }
    cacheBytes = total;
    if (total <= CACHE_MAX) return;
    stats.sort((a, b) => a.at - b.at);
    for (const e of stats) {
      if (total <= CACHE_MAX) break;
      await fsp.unlink(path.join(cacheDir, e.n)).catch(() => {});
      total -= e.size;
    }
    cacheBytes = total;
  } catch {}
}

let active = 0;
const waiters = [];
async function withSlot(fn) {
  if (active >= CONCURRENCY) await new Promise((r) => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    const next = waiters.shift();
    if (next) next();
  }
}

const inflight = new Map();
const pathCache = new Map(); // mediaId -> file_path
const negative = new Map(); // mediaId -> expiresAt

// B-032/B-053: cache curto em memoria para evitar repetir getFile 400 contra bots alternativos
const fallbackFailCache = new Map(); // `${tokenHash}:${providerKey}` -> expiresAt
const FALLBACK_FAIL_TTL_MS = 10 * 60 * 1000;
const FALLBACK_FAIL_MAX = 4096;

function tokenKeyHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
}

function isFallbackNegative(token, fileId) {
  const key = `${tokenKeyHash(token)}:${fileId}`;
  const exp = fallbackFailCache.get(key);
  if (!exp) return false;
  if (exp <= Date.now()) {
    fallbackFailCache.delete(key);
    return false;
  }
  return true;
}

function markFallbackNegative(token, fileId) {
  if (fallbackFailCache.size >= FALLBACK_FAIL_MAX) {
    const firstKey = fallbackFailCache.keys().next().value;
    if (firstKey) fallbackFailCache.delete(firstKey);
  }
  fallbackFailCache.set(`${tokenKeyHash(token)}:${fileId}`, Date.now() + FALLBACK_FAIL_TTL_MS);
}

function isInvalidFileIdError(err) {
  if (!err) return false;
  const txt = `${err.code || ''} ${err.description || ''} ${err.message || ''}`;
  return err.status === 400 || /wrong file[_ ]?id|file_id_invalid|file_reference/i.test(txt);
}

function orderedFallbackBots(tokensMap, primaryBotRef, primaryToken) {
  const out = [];
  const seenTokens = new Set();
  if (primaryToken) seenTokens.add(primaryToken);

  const pushEntry = (ref, tk) => {
    if (!tk || seenTokens.has(tk)) return;
    seenTokens.add(tk);
    out.push({ botRef: ref, token: tk });
  };

  if (primaryBotRef) {
    pushEntry(`${primaryBotRef}_LEGACY`, tokensMap[`${primaryBotRef}_LEGACY`]);
  }
  for (const ref of Object.keys(tokensMap).sort((a, b) => {
    const aLegacy = a.endsWith('_LEGACY') ? 0 : 1;
    const bLegacy = b.endsWith('_LEGACY') ? 0 : 1;
    return aLegacy - bLegacy || a.localeCompare(b);
  })) {
    pushEntry(ref, tokensMap[ref]);
  }
  return out;
}

async function tg(token, method, body) {
  let res;
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (transportErr) {
    const err = new Error('telegram_transport');
    err.status = 502;
    err.code = scrubToken(transportErr?.message || 'transport_error');
    throw err;
  }
  const json = await res.json().catch(() => null);
  if (!json || !json.ok) {
    const err = new Error('telegram');
    err.status = res.status;
    err.code = scrubToken(json?.description || '');
    err.retry_after = json?.parameters?.retry_after;
    throw err;
  }
  return json.result;
}

async function download(token, filePath, timeoutMs = TIMEOUT_MS) {
  for (let tent = 1; ; tent++) {
    try {
      return await baixarUma(token, filePath, timeoutMs);
    } catch (err) {
      // ECONNRESET/timeout do Telegram: ate 2 novas tentativas com espera curta
      if (tent >= 3) throw err;
      await new Promise((r) => setTimeout(r, 300 * tent));
    }
  }
}

async function baixarUma(token, filePath, timeoutMs = TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    const err = new Error('telegram_file_transport');
    err.status = 502;
    throw err;
  }
  if (!res.ok) {
    const err = new Error('telegram_file');
    err.status = res.status;
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
}

// um retry em 429 respeitando retry_after (limite curto para nao segurar a requisicao)
async function tgRetry(token, method, body, retryMs = RECOVERY_TIMEOUT_MS) {
  try {
    return await tg(token, method, body);
  } catch (err) {
    if (err.status === 429 || err.retry_after) {
      const wait = Math.min(Number(err.retry_after) || 3, 5) * 1000;
      await new Promise((r) => setTimeout(r, wait));
      return await tg(token, method, body);
    }
    throw err;
  }
}

function isRecoverable(err) {
  if (!err) return false;
  const txt = `${err.code || ''} ${err.description || ''} ${err.message || ''}`;
  return /wrong file[_ ]?id|file_id_invalid|file_reference|file id|telegram_file|timeout|aborted|TimeoutError|23/i.test(txt);
}

const recoveryActive = { n: 0 };
const recoveryWaiters = [];
async function withRecoverySlot(fn) {
  if (recoveryActive.n >= RECOVERY_MAX) await new Promise((r) => recoveryWaiters.push(r));
  recoveryActive.n++;
  try {
    return await fn();
  } finally {
    recoveryActive.n--;
    const next = recoveryWaiters.shift();
    if (next) next();
  }
}

const toChat = (id) => Number(`-100${id}`);

export default async function mediaRoutes(app, opts) {
  const pool = opts?.pool || new (await import('pg')).default.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const tgFn = opts?.tg || tg;
  const tgRetryFn = opts?.tgRetry || tgRetry;
  const downloadFn = opts?.download || download;
  const getTokens = () => (opts?.tokens ? opts.tokens : (loadTokens(), tokens));
  const cacheDir = opts?.cacheDir || process.env.NOX_MEDIA_CACHE || CACHE_DIR;
  const variantDir = opts?.variantDir || resolveVariantDir();
  VARIANT_DIR = variantDir;
  await fsp.mkdir(cacheDir, { recursive: true }).catch(() => {});
  await cacheSweep(cacheDir);
  app.log.info({ cache: cacheDir, variants: variantDir, max: CACHE_MAX, bots: Object.keys(getTokens()).length }, 'media gateway');

  // Bounded in-memory LRU metadata cache for immutable PUBLIC media rows
  const META_CACHE_MAX = 10000;
  const META_CACHE_TTL_MS = 10 * 60 * 1000;
  const metaCache = new Map();

  function getCachedPublicMedia(mediaId) {
    const entry = metaCache.get(mediaId);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      metaCache.delete(mediaId);
      return null;
    }
    metaCache.delete(mediaId);
    metaCache.set(mediaId, entry);
    return entry.row;
  }

  function setCachedPublicMedia(mediaId, mediaRow) {
    if (
      !mediaRow ||
      !mediaRow.provider_key ||
      !ALLOWED_MEDIA_STATUS.has(mediaRow.status) ||
      mediaRow.access_class !== 'PUBLIC'
    ) {
      metaCache.delete(mediaId);
      return;
    }
    if (metaCache.has(mediaId)) {
      metaCache.delete(mediaId);
    } else if (metaCache.size >= META_CACHE_MAX) {
      const oldestKey = metaCache.keys().next().value;
      if (oldestKey !== undefined) metaCache.delete(oldestKey);
    }
    metaCache.set(mediaId, { row: mediaRow, expiresAt: Date.now() + META_CACHE_TTL_MS });
  }

  // encaminha a midia para um canal de destino e devolve buffer + file_id novo.
  // reaproveita media_recovery quando existir: nao encaminha de novo.
  async function recoverMedia(mediaId, row, log) {
    const known = await pool.query(
      'select dest_chat, dest_message_id, file_id, bytes, sha_ok from media_recovery where media_id = $1',
      [mediaId]
    );
    const curTokens = getTokens();
    const token = curTokens[RECOVERY_SRC_TOKEN];
    if (!token) throw new Error('sem_token_recuperacao');

    let fileId = known.rows[0]?.file_id || null;
    let destChat = known.rows[0]?.dest_chat || null;
    let destMsg = known.rows[0]?.dest_message_id || null;
    let shaOk = known.rows[0]?.sha_ok ?? null;

    if (!fileId) {
      const idx = await pool.query('select chat_id, message_id, provider_key, bot_ref from media_index where media_id = $1', [mediaId]);
      const src = idx.rows[0];
      if (!src) {
        log?.info({ id: mediaId }, 'recuperacao: sem indice');
        return null;
      }
      if (src.provider_key && src.bot_ref && curTokens[src.bot_ref]) {
        try {
          const tk = curTokens[src.bot_ref];
          const g2 = await tgRetryFn(tk, 'getFile', { file_id: src.provider_key });
          const b2 = await download(tk, g2.file_path, RECOVERY_TIMEOUT_MS);
          if (b2 && b2.length) {
            const s2 = crypto.createHash('sha256').update(b2).digest('hex');
            if (!row.sha256 || s2 === row.sha256) {
              log?.info({ id: mediaId, bot: src.bot_ref }, 'midia servida por file_id do indice');
              return b2;
            }
            log?.warn({ id: mediaId }, 'indice pk sha divergente');
          }
        } catch (e) {
          log?.warn({ id: mediaId, bot: src.bot_ref, err: String(e && e.message) }, 'indice pk falhou, encaminhando');
        }
      }
      const dest = await pool.query(
        `select d.chat as chat, count(r.media_id) as n
           from unnest($1::bigint[]) as d(chat)
           left join media_recovery r
             on r.dest_chat = d.chat and r.created_at >= date_trunc('day', now())
          where d.chat <> $2
          group by 1 order by n asc, random() limit 1`,
        [RECOVERY_DESTS, src.chat_id]
      );
      if (!dest.rows[0]) return null;
      destChat = Number(dest.rows[0].chat);
      const fwd = await tgRetry(token, 'forwardMessage', {
        chat_id: toChat(destChat),
        from_chat_id: toChat(Number(src.chat_id)),
        message_id: Number(src.message_id)
      });
      fileId = fwd?.document?.file_id || null;
      destMsg = fwd?.message_id || null;
      if (!fileId) {
        log?.warn({ id: mediaId, dest: destChat }, 'recuperacao: forward sem documento');
        return null;
      }
      log?.info({ id: mediaId, dest: destChat, msg: fwd.message_id }, 'recuperacao: encaminhado');
    } else {
      log?.info({ id: mediaId, dest: destChat }, 'recuperacao: file_id reaproveitado');
    }

    const got = await tgRetryFn(token, 'getFile', { file_id: fileId });
    const buffer = await downloadFn(token, got.file_path, RECOVERY_TIMEOUT_MS);
    if (!buffer || buffer.length === 0) throw new Error('vazio');
    const sha = crypto.createHash('sha256').update(buffer).digest('hex');
    const ok = !row.sha256 || sha === row.sha256;
    if (!known.rows[0]) {
      await pool.query(
        `insert into media_recovery (media_id, dest_chat, dest_message_id, file_id, bytes, sha_ok)
         values ($1, $2, $3, $4, $5, $6) on conflict (media_id) do nothing`,
        [mediaId, destChat, destMsg, fileId, buffer.length, ok]
      );
    } else if (known.rows[0].sha_ok !== ok) {
      await pool.query('update media_recovery set sha_ok = $2 where media_id = $1', [mediaId, ok]);
    }
    shaOk = ok;
    if (!ok) {
      const err = new Error('sha256_divergente');
      err.shaOk = false;
      throw err;
    }
    await pool.query('update media set provider_key = $2, bot_reference = $3 where id = $1', [mediaId, fileId, RECOVERY_SRC_TOKEN]).catch(() => {});
    metaCache.delete(mediaId);
    return buffer;
  }

function sendNoStoreError(reply, code, payload) {
  reply.removeHeader('etag');
  reply.header('content-type', 'application/json; charset=utf-8');
  reply.header('cache-control', 'no-store, no-cache, must-revalidate');
  reply.header('cdn-cache-control', 'no-store');
  reply.header('cloudflare-cdn-cache-control', 'no-store');
  return reply.code(code).send(payload);
}

function setSuccessMediaHeaders(reply, row, id, variantWidth, etag) {
  reply.header('content-type', variantWidth ? 'image/webp' : (row.mime || 'application/octet-stream'));
  reply.header('cache-control', 'public, max-age=31536000, immutable');
  reply.header('etag', etag);
  reply.header('x-content-type-options', 'nosniff');
}

  app.get('/midia/:id', async (req, reply) => {
    const id = String(req.params.id || '');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return sendNoStoreError(reply, 400, { erro: 'id_invalido' });
    }
    const neg = negative.get(id);
    if (neg && neg > Date.now()) return sendNoStoreError(reply, 404, { erro: 'midia_inexistente' });

    let row = getCachedPublicMedia(id);
    if (!row) {
      try {
        const q = await pool.query(
          'select id, provider_key, bot_reference, mime, bytes, sha256, access_class, status, storage_ready, purpose from media where id = $1',
          [id]
        );
        row = q.rows[0];
      } catch {
        return sendNoStoreError(reply, 503, { erro: 'banco_indisponivel' });
      }
      if (!row || !row.provider_key) {
        negative.set(id, Date.now() + 60000);
        return sendNoStoreError(reply, 404, { erro: 'midia_inexistente' });
      }
      if (!ALLOWED_MEDIA_STATUS.has(row.status) || row.access_class !== 'PUBLIC') {
        return sendNoStoreError(reply, 404, { erro: 'midia_inexistente' });
      }
      setCachedPublicMedia(id, row);
    }

    const { width: variantWidth, poster: variantPoster, animated: variantAnimated } = variantSpecFor(req.query, row.mime);
    const etag = variantWidth
      ? `"${row.sha256 || id}-w${variantWidth}${variantPoster ? '-poster' : ''}"`
      : row.sha256 ? `"${row.sha256}"` : `"${id}"`;

    // 1. Check pre-encoded WebP variant on disk BEFORE original cachePath
    if (variantWidth) {
      const vPath = variantPath(id, row.sha256, variantWidth, variantPoster, variantDir);
      try {
        const cachedVariant = await fsp.readFile(vPath);
        if (cachedVariant.length > 0) {
          await fsp.utimes(vPath, new Date(), new Date()).catch(() => {});
          setSuccessMediaHeaders(reply, row, id, variantWidth, etag);
          if (req.headers['if-none-match'] === etag) return reply.code(304).send();
          reply.header('content-length', String(cachedVariant.length));
          reply.header('x-nox-cache', 'HIT');
          reply.header('x-nox-opt', variantPoster ? 'webp-poster' : variantAnimated ? 'webp-anim' : 'webp');
          return reply.send(cachedVariant);
        }
      } catch {}
    }

    // 2. Check original file in cacheDir
    const cachePath = path.join(cacheDir, id);
    try {
      const st = await fsp.stat(cachePath);
      const now = new Date();
      await fsp.utimes(cachePath, now, now).catch(() => {});
      setSuccessMediaHeaders(reply, row, id, variantWidth, etag);
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      if (variantWidth) {
        const sent = await sendVariant(reply, id, row.sha256, variantWidth, cachePath, null, { poster: variantPoster, animated: variantAnimated, variantDir });
        if (sent) return;
        resetVariantHeaders(reply, row, id);
      }
      reply.header('content-length', String(st.size));
      reply.header('x-nox-cache', 'HIT');
      return reply.send(fs.createReadStream(cachePath));
    } catch {}

    const curTokens = getTokens();
    const token = curTokens[row.bot_reference];
    if (!token && Object.keys(curTokens).length === 0) {
      return sendNoStoreError(reply, 503, { erro: 'midia_sem_credencial', bot: row.bot_reference });
    }

    const recoveryToken = curTokens[RECOVERY_SRC_TOKEN];
    let buffer;
    try {
      buffer = await inflight.get(id);
      if (!buffer) {
        const p = withSlot(async () => {
          const cachedPath = pathCache.get(id);
          const tryTokenDownload = async (activeToken) => {
            const filePath = cachedPath || (await tgFn(activeToken, 'getFile', { file_id: row.provider_key })).file_path;
            pathCache.set(id, filePath);
            try {
              return await downloadFn(activeToken, filePath);
            } catch (dlErr) {
              if (cachedPath) {
                pathCache.delete(id);
                const freshPath = (await tgFn(activeToken, 'getFile', { file_id: row.provider_key })).file_path;
                pathCache.set(id, freshPath);
                return await downloadFn(activeToken, freshPath);
              }
              throw dlErr;
            }
          };

          try {
            if (token) {
              try {
                return await tryTokenDownload(token);
              } catch (primaryErr) {
                pathCache.delete(id);
                if (!isInvalidFileIdError(primaryErr)) throw primaryErr;
                const fallbacks = orderedFallbackBots(curTokens, row.bot_reference, token);
                for (const fb of fallbacks) {
                  if (isFallbackNegative(fb.token, row.provider_key)) continue;
                  try {
                    const got = await tgRetryFn(fb.token, 'getFile', { file_id: row.provider_key });
                    if (got && got.file_path) {
                      const dl = await downloadFn(fb.token, got.file_path);
                      if (dl && dl.length) {
                        req.log?.info?.({ id, bot: row.bot_reference, fallbackBot: fb.botRef }, 'midia recuperada por bot fallback');
                        return dl;
                      }
                    }
                  } catch (fbErr) {
                    if (isInvalidFileIdError(fbErr)) markFallbackNegative(fb.token, row.provider_key);
                  }
                }
                throw primaryErr;
              }
            }
            const fallbacks = orderedFallbackBots(curTokens, row.bot_reference, null);
            for (const fb of fallbacks) {
              if (isFallbackNegative(fb.token, row.provider_key)) continue;
              try {
                const got = await tgRetryFn(fb.token, 'getFile', { file_id: row.provider_key });
                if (got && got.file_path) {
                  const dl = await downloadFn(fb.token, got.file_path);
                  if (dl && dl.length) return dl;
                }
              } catch (fbErr) {
                if (isInvalidFileIdError(fbErr)) markFallbackNegative(fb.token, row.provider_key);
              }
            }
            const missingErr = new Error('midia_sem_credencial');
            missingErr.status = 400;
            missingErr.code = 'wrong file identifier';
            throw missingErr;
          } catch (err) {
            pathCache.delete(id);
            if (!isRecoverable(err) || !recoveryToken) throw err;
            // no maximo 1 encaminhamento por requisicao, no maximo 2 recuperacoes simultaneas
            return await withRecoverySlot(() => recoverMedia(id, row, req.log));
          }
        });
        const tracked = p.finally(() => inflight.delete(id));
        tracked.catch(() => {});
        inflight.set(id, tracked);
        buffer = await tracked;
      }
      if (!buffer || buffer.length === 0) throw new Error('vazio');
    } catch (err) {
      metaCache.delete(id);
      req.log.warn({ id, bot: row.bot_reference, status: err?.status, code: scrubToken(err?.code), desc: scrubToken(err?.desc), recovery: err?.shaOk }, 'falha ao buscar midia');
      return sendNoStoreError(reply, 502, { erro: 'midia_indisponivel', detalhe: err?.shaOk === false ? 'sha256_divergente' : 'midia_indisponivel' });
    }

    const tmp = `${cachePath}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, buffer).catch(() => {});
    await fsp.rename(tmp, cachePath).catch(() => {});
    cacheBytes += buffer.length;
    if (cacheBytes > CACHE_MAX) cacheSweep(cacheDir).catch(() => {});

    const mimeLower = String(row.mime || '').toLowerCase();
    const isCoverOrRaw = (!variantWidth && (!row.purpose || row.purpose === 'cover')) || row.purpose === 'cover' || req.query?.purpose === 'cover';
    if (isCoverOrRaw && mimeLower.startsWith('image/') && mimeLower !== 'image/gif') {
      setImmediate(() => {
        warmCoverVariants(id, buffer, { sha256: row.sha256, mime: row.mime, variantDir }).catch(() => {});
      });
    }

    setSuccessMediaHeaders(reply, row, id, variantWidth, etag);
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    if (variantWidth) {
      const sent = await sendVariant(reply, id, row.sha256, variantWidth, null, buffer, { poster: variantPoster, animated: variantAnimated, variantDir });
      if (sent) return;
      resetVariantHeaders(reply, row, id);
    }
    reply.header('content-length', String(buffer.length));
    reply.header('x-nox-cache', 'MISS');
    return reply.send(buffer);
  });

  app.get('/midia/status', async (req, reply) => {
    if (!servicoAutorizado(req) && !isDirectLoopback(req)) {
      return sendNoStoreError(reply, 401, { erro: 'nao_autorizado' });
    }
    const curTokens = getTokens();
    let recuperacoes = null;
    try {
      const q = await pool.query('select count(*)::int as total, count(*) filter (where created_at >= date_trunc(\'day\', now()))::int as hoje from media_recovery');
      recuperacoes = q.rows[0];
    } catch {}
    return {
      bots_configurados: Object.keys(curTokens).length,
      bots: Object.keys(curTokens).sort(),
      cache_dir: cacheDir,
      variant_dir: variantDir,
      cache_bytes: cacheBytes,
      cache_max: CACHE_MAX,
      concorrencia: CONCURRENCY,
      recuperacoes
    };
  });
}
