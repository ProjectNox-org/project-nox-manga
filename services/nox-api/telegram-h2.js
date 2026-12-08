import http2 from 'node:http2';
import https from 'node:https';
import { Buffer } from 'node:buffer';

const TG_ORIGIN = 'https://api.telegram.org';
const TG_HOST = 'api.telegram.org';

// Fallback persistent TLS pool when HTTP/2 session recycles or hits protocol fallback
const httpsKeepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 64,
  maxFreeSockets: 32
});

const H2_POOL_SIZE = Math.max(1, Math.min(8, Number(process.env.NOX_TG_H2_POOL_SIZE || 4) || 4));
const H2_INITIAL_WINDOW_BYTES = 4 * 1024 * 1024;
const H2_LOCAL_WINDOW_BYTES = 16 * 1024 * 1024;

// Multi-session HTTP/2 pool with 4 MiB / 16 MiB flow-control windows so multi-MB chapter pages
// transfer at full line rate instead of choking on Node's 64 KiB HTTP/2 default window.
const h2Pool = Array.from({ length: H2_POOL_SIZE }, (_, index) => ({
  index,
  session: null,
  connectPromise: null,
  disabledUntil: 0,
  pingTimer: null,
  reconnectTimer: null,
  activeStreams: 0
}));
let poolCursor = 0;
let h2RequestsTotal = 0;
let h1FallbackRequestsTotal = 0;
let h2ConnectsTotal = 0;
let shuttingDown = false;

function clearSlotPingTimer(slot) {
  if (slot.pingTimer) {
    clearInterval(slot.pingTimer);
    slot.pingTimer = null;
  }
}

function clearSlotReconnectTimer(slot) {
  if (slot.reconnectTimer) {
    clearTimeout(slot.reconnectTimer);
    slot.reconnectTimer = null;
  }
}

function isTestEnv() {
  return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test' || process.env.NODE_TEST_CONTEXT);
}

function scheduleSlotReconnect(slot) {
  if (shuttingDown || slot.reconnectTimer || isTestEnv()) {
    return;
  }
  const waitMs = Math.max(1000, slot.disabledUntil - Date.now());
  slot.reconnectTimer = setTimeout(() => {
    slot.reconnectTimer = null;
    if (!shuttingDown) {
      void connectSlotSession(slot).catch(() => {});
    }
  }, waitMs);
  slot.reconnectTimer.unref?.();
}

function resetH2Slot(slot, targetSession, { scheduleReconnect = false } = {}) {
  if (slot.session && (!targetSession || slot.session === targetSession)) {
    const old = slot.session;
    slot.session = null;
    clearSlotPingTimer(slot);
    try {
      old.destroy();
    } catch {
      /* ignore destroy error */
    }
    if (scheduleReconnect) {
      scheduleSlotReconnect(slot);
    }
  }
}

async function connectSlotSession(slot) {
  if (Date.now() < slot.disabledUntil) return null;
  if (slot.session && !slot.session.closed && !slot.session.destroyed) {
    return slot.session;
  }
  if (slot.connectPromise) return slot.connectPromise;

  slot.connectPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (sess) => {
      if (settled) return;
      settled = true;
      slot.connectPromise = null;
      resolve(sess);
    };

    try {
      const client = http2.connect(TG_ORIGIN, {
        peerMaxConcurrentStreams: 100,
        maxSessionMemory: 64,
        settings: {
          initialWindowSize: H2_INITIAL_WINDOW_BYTES,
          maxConcurrentStreams: 100
        }
      });
      client.setTimeout(0);

      const connectTimer = setTimeout(() => {
        try {
          client.destroy();
        } catch {
          /* ignore */
        }
        finish(null);
      }, 5000);
      connectTimer.unref?.();

      client.once('connect', () => {
        clearTimeout(connectTimer);
        try {
          client.setLocalWindowSize?.(H2_LOCAL_WINDOW_BYTES);
        } catch {
          /* ignore unsupported local window call */
        }
        slot.session = client;
        h2ConnectsTotal++;
        clearSlotReconnectTimer(slot);
        clearSlotPingTimer(slot);
        slot.pingTimer = setInterval(() => {
          if (!slot.session || slot.session !== client || client.closed || client.destroyed) {
            clearSlotPingTimer(slot);
            return;
          }
          try {
            client.ping((err) => {
              if (err) resetH2Slot(slot, client, { scheduleReconnect: true });
            });
          } catch {
            resetH2Slot(slot, client, { scheduleReconnect: true });
          }
        }, 25_000);
        slot.pingTimer.unref?.();
        finish(client);
      });

      const onDrop = () => {
        clearTimeout(connectTimer);
        resetH2Slot(slot, client, { scheduleReconnect: true });
        finish(null);
      };
      client.once('error', onDrop);
      client.once('close', onDrop);
      client.on('goaway', () => {
        resetH2Slot(slot, client, { scheduleReconnect: true });
      });
    } catch {
      finish(null);
    }
  });

  return slot.connectPromise;
}

function pickH2Slot() {
  let bestSlot = null;
  let bestStreams = Infinity;
  const now = Date.now();
  for (let offset = 0; offset < H2_POOL_SIZE; offset++) {
    const idx = (poolCursor + offset) % H2_POOL_SIZE;
    const slot = h2Pool[idx];
    if (slot.session && !slot.session.closed && !slot.session.destroyed && now >= slot.disabledUntil) {
      if (slot.activeStreams < bestStreams) {
        bestStreams = slot.activeStreams;
        bestSlot = slot;
        if (bestStreams === 0) break;
      }
    }
  }
  if (bestSlot) {
    poolCursor = (bestSlot.index + 1) % H2_POOL_SIZE;
    return bestSlot;
  }
  const slot = h2Pool[poolCursor];
  poolCursor = (poolCursor + 1) % H2_POOL_SIZE;
  return slot;
}

export async function warmTelegramH2Pool() {
  if (shuttingDown || isTestEnv()) {
    return getTelegramTransportStats();
  }
  await Promise.allSettled(h2Pool.map((slot) => connectSlotSession(slot)));
  return getTelegramTransportStats();
}

function h2Request(session, { method, reqPath, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stream;
    let timer;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        stream?.close(http2.constants.NGHTTP2_CANCEL);
      } catch {
        /* ignore */
      }
      reject(err);
    };

    try {
      const reqHeaders = {
        ':method': method,
        ':path': reqPath,
        ...headers
      };
      stream = session.request(reqHeaders, { endStream: !body });

      timer = setTimeout(() => {
        const err = new Error('telegram_timeout');
        err.code = 'TimeoutError';
        err.isH2Transport = true;
        fail(err);
      }, timeoutMs);
      timer.unref?.();

      let status = 502;
      const chunks = [];
      let totalBytes = 0;

      stream.on('response', (respHeaders) => {
        status = Number(respHeaders[':status'] || 502);
      });
      stream.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > 25 * 1024 * 1024) {
          fail(new Error('telegram_payload_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ status, buffer: Buffer.concat(chunks, totalBytes) });
      });
      stream.on('error', (err) => {
        err.isH2Transport = true;
        fail(err);
      });

      if (body) {
        stream.end(body);
      }
    } catch (err) {
      err.isH2Transport = true;
      fail(err);
    }
  });
}

function httpsKeepAliveRequest({ method, reqPath, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = https.request(
      {
        hostname: TG_HOST,
        port: 443,
        path: reqPath,
        method,
        headers,
        agent: httpsKeepAliveAgent,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > 25 * 1024 * 1024) {
            res.destroy();
            if (!settled) {
              settled = true;
              reject(new Error('telegram_payload_too_large'));
            }
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({ status: Number(res.statusCode || 502), buffer: Buffer.concat(chunks, totalBytes) });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('telegram_timeout'), { code: 'TimeoutError' }));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (body) req.end(body);
    else req.end();
  });
}

export async function telegramTransportRequest({ method = 'GET', path: reqPath, headers = {}, body = null, timeoutMs = 12000 }) {
  const slot = pickH2Slot();
  const session = await connectSlotSession(slot);
  if (session) {
    slot.activeStreams++;
    try {
      h2RequestsTotal++;
      return await h2Request(session, { method, reqPath, headers, body, timeoutMs });
    } catch (err) {
      if (err?.code === 'ERR_HTTP2_CONNECT_ERROR' || err?.code === 'ERR_HTTP2_ERROR') {
        slot.disabledUntil = Date.now() + 30_000;
      }
      resetH2Slot(slot, session, { scheduleReconnect: true });
      // Fall through cleanly once to persistent HTTP/1.1 keep-alive agent
    } finally {
      slot.activeStreams = Math.max(0, slot.activeStreams - 1);
    }
  }
  h1FallbackRequestsTotal++;
  return await httpsKeepAliveRequest({ method, reqPath, headers, body, timeoutMs });
}

export function getTelegramTransportStats() {
  let activeSessions = 0;
  let activeStreams = 0;
  for (const slot of h2Pool) {
    activeStreams += slot.activeStreams || 0;
    if (slot.session && !slot.session.closed && !slot.session.destroyed) {
      activeSessions++;
    }
  }
  return {
    poolSize: H2_POOL_SIZE,
    activeH2Sessions: activeSessions,
    activeStreams,
    initialWindowBytes: H2_INITIAL_WINDOW_BYTES,
    localWindowBytes: H2_LOCAL_WINDOW_BYTES,
    h2ConnectsTotal,
    h2RequestsTotal,
    h1FallbackRequestsTotal
  };
}

export function closeTelegramTransport() {
  shuttingDown = true;
  for (const slot of h2Pool) {
    clearSlotReconnectTimer(slot);
    resetH2Slot(slot, null, { scheduleReconnect: false });
  }
  try {
    httpsKeepAliveAgent.destroy();
  } catch {
    /* ignore */
  }
}
