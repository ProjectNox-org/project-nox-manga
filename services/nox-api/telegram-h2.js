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

let h2Session = null;
let h2ConnectPromise = null;
let h2DisabledUntil = 0;
let h2PingTimer = null;

function clearPingTimer() {
  if (h2PingTimer) {
    clearInterval(h2PingTimer);
    h2PingTimer = null;
  }
}

function resetH2Session(session) {
  if (h2Session && (!session || h2Session === session)) {
    const old = h2Session;
    h2Session = null;
    clearPingTimer();
    try {
      old.destroy();
    } catch {
      /* ignore destroy error */
    }
  }
}

async function getH2Session() {
  if (Date.now() < h2DisabledUntil) return null;
  if (h2Session && !h2Session.closed && !h2Session.destroyed) {
    return h2Session;
  }
  if (h2ConnectPromise) return h2ConnectPromise;

  h2ConnectPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (sess) => {
      if (settled) return;
      settled = true;
      h2ConnectPromise = null;
      resolve(sess);
    };

    try {
      const client = http2.connect(TG_ORIGIN, {
        peerMaxConcurrentStreams: 100,
        maxSessionMemory: 16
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
        h2Session = client;
        clearPingTimer();
        h2PingTimer = setInterval(() => {
          if (!h2Session || h2Session !== client || client.closed || client.destroyed) {
            clearPingTimer();
            return;
          }
          try {
            client.ping((err) => {
              if (err) resetH2Session(client);
            });
          } catch {
            resetH2Session(client);
          }
        }, 25_000);
        h2PingTimer.unref?.();
        finish(client);
      });

      const onDrop = () => {
        clearTimeout(connectTimer);
        resetH2Session(client);
        finish(null);
      };
      client.once('error', onDrop);
      client.once('close', onDrop);
      client.on('goaway', () => {
        resetH2Session(client);
      });
    } catch {
      finish(null);
    }
  });

  return h2ConnectPromise;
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
  const session = await getH2Session();
  if (session) {
    try {
      return await h2Request(session, { method, reqPath, headers, body, timeoutMs });
    } catch (err) {
      resetH2Session(session);
      if (err?.code === 'ERR_HTTP2_CONNECT_ERROR' || err?.code === 'ERR_HTTP2_ERROR') {
        h2DisabledUntil = Date.now() + 30_000;
      }
      // Fall through cleanly once to persistent HTTP/1.1 keep-alive agent
    }
  }
  return await httpsKeepAliveRequest({ method, reqPath, headers, body, timeoutMs });
}

export function closeTelegramTransport() {
  resetH2Session();
  try {
    httpsKeepAliveAgent.destroy();
  } catch {
    /* ignore */
  }
}
