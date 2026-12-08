import cluster from 'node:cluster';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import pg from 'pg';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

const parsedWorkers = Number(process.env.WEB_WORKERS || 0);
const cpuCount = os.cpus().length || 2;
const WORKER_COUNT = Number.isFinite(parsedWorkers) && parsedWorkers >= 1
  ? Math.min(8, Math.floor(parsedWorkers))
  : Math.min(4, Math.max(1, cpuCount));

if (cluster.isPrimary) {
  let shuttingDown = false;
  const respawnBackoff = new Map();
  let pgListenClient = null;
  let pgReconnectTimer = null;
  let pgKeepaliveTimer = null;
  let pgReconnectAttempt = 0;
  let pgHasConnectedOnce = false;

  console.log(`[nox-web-cluster] primary=${process.pid} spawning workers=${WORKER_COUNT} cpus=${cpuCount}`);

  const broadcastToAllWorkers = (msg) => {
    for (const id of Object.keys(cluster.workers || {})) {
      const target = cluster.workers[id];
      if (target && target.isConnected()) {
        try {
          target.send(msg);
        } catch {
          // Ignore disconnected worker during rolling exit
        }
      }
    }
  };

  const startPgReleasesListener = async () => {
    if (shuttingDown || !process.env.DATABASE_URL) return;
    if (pgKeepaliveTimer) {
      clearInterval(pgKeepaliveTimer);
      pgKeepaliveTimer = null;
    }
    if (pgReconnectTimer) {
      clearTimeout(pgReconnectTimer);
      pgReconnectTimer = null;
    }

    const client = new pg.Client({
      connectionString: process.env.DATABASE_URL,
      application_name: 'nox-web-releases-listener',
      keepAlive: true
    });
    pgListenClient = client;

    const clearPgKeepalive = () => {
      if (pgKeepaliveTimer) {
        clearInterval(pgKeepaliveTimer);
        pgKeepaliveTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (shuttingDown) return;
      clearPgKeepalive();
      if (pgListenClient === client) {
        pgListenClient = null;
      }
      try { client.removeAllListeners(); } catch { /* ignore cleanup error */ }
      client.end().catch(() => {});
      const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(pgReconnectAttempt, 5)));
      pgReconnectAttempt += 1;
      pgReconnectTimer = setTimeout(() => {
        void startPgReleasesListener();
      }, delayMs);
    };

    client.on('error', (err) => {
      console.warn(`[nox-web-cluster] PG LISTEN error: ${err?.message || err}`);
      scheduleReconnect();
    });
    client.on('end', () => {
      if (!shuttingDown) scheduleReconnect();
    });
    client.on('notification', (msg) => {
      if (msg?.channel === 'nox_releases_changed') {
        broadcastToAllWorkers({
          type: 'nox:invalidate',
          channel: 'releases_event',
          key: msg.payload || ''
        });
      }
    });

    try {
      await client.connect();
      await client.query("SET idle_session_timeout = '0'");
      await client.query("SET statement_timeout = '5000'");
      await client.query('LISTEN nox_releases_changed');
      const reconnected = pgHasConnectedOnce;
      pgHasConnectedOnce = true;
      pgReconnectAttempt = 0;
      clearPgKeepalive();
      pgKeepaliveTimer = setInterval(() => {
        if (pgListenClient !== client || shuttingDown) {
          clearPgKeepalive();
          return;
        }
        client.query('SELECT 1').catch(() => {
          scheduleReconnect();
        });
      }, 60_000);
      pgKeepaliveTimer.unref?.();
      if (reconnected) {
        broadcastToAllWorkers({
          type: 'nox:invalidate',
          channel: 'releases_event',
          key: JSON.stringify({ op: 'RESYNC', mode: 'ALL' })
        });
      }
      console.log('[nox-web-cluster] PG LISTEN nox_releases_changed active');
    } catch (err) {
      console.warn(`[nox-web-cluster] PG LISTEN connect failed: ${err?.message || err}`);
      scheduleReconnect();
    }
  };

  void startPgReleasesListener();

  const spawnWorker = () => {
    if (shuttingDown) return;
    const worker = cluster.fork();
    worker.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'nox:invalidate' && typeof msg.channel === 'string') {
        for (const id of Object.keys(cluster.workers || {})) {
          const sibling = cluster.workers[id];
          if (sibling && sibling.id !== worker.id && sibling.isConnected()) {
            try {
              sibling.send(msg);
            } catch {
              // Ignore disconnected sibling during rolling exit
            }
          }
        }
      }
    });
  };

  for (let i = 0; i < WORKER_COUNT; i += 1) {
    spawnWorker();
  }

  cluster.on('exit', (worker, code, signal) => {
    if (shuttingDown) return;
    console.warn(`[nox-web-cluster] worker ${worker.process.pid} exited (code=${code}, signal=${signal}); restarting`);
    const now = Date.now();
    const prev = respawnBackoff.get(worker.id) || 0;
    const delayMs = now - prev < 2000 ? 1000 : 150;
    respawnBackoff.set(worker.id, now);
    setTimeout(spawnWorker, delayMs);
  });

  const gracefulShutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[nox-web-cluster] received ${sig}, shutting down workers cleanly`);
    if (pgKeepaliveTimer) {
      clearInterval(pgKeepaliveTimer);
      pgKeepaliveTimer = null;
    }
    if (pgReconnectTimer) {
      clearTimeout(pgReconnectTimer);
      pgReconnectTimer = null;
    }
    if (pgListenClient) {
      pgListenClient.end().catch(() => {});
      pgListenClient = null;
    }
    for (const id of Object.keys(cluster.workers || {})) {
      const w = cluster.workers[id];
      if (w) {
        try {
          w.kill('SIGTERM');
        } catch {
          // Worker already exited
        }
      }
    }
    setTimeout(() => process.exit(0), 12_000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
} else {
  globalThis.__noxClusterBroadcast = (channel, key) => {
    if (typeof process.send === 'function' && process.connected) {
      process.send({ type: 'nox:invalidate', channel, key });
    }
  };

  process.on('message', (msg) => {
    if (msg && typeof msg === 'object' && msg.type === 'nox:invalidate' && typeof msg.channel === 'string') {
      const fn = globalThis.__noxHandleClusterInvalidation;
      if (typeof fn === 'function') {
        fn(msg.channel, msg.key);
      }
    }
  });

  const buildEntry = pathToFileURL(path.resolve(process.cwd(), 'build/handler.js')).href;
  const { handler } = await import(buildEntry);

  const port = Number(process.env.PORT || 4400);
  const host = process.env.HOST || '127.0.0.1';

  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      console.error(`[nox-web worker=${process.pid}] unhandled HTTP error:`, err?.message || err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end('Internal Error');
      }
    });
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.listen(port, host, () => {
    console.log(`[nox-web worker=${process.pid}] listening on http://${host}:${port}`);
  });

  const shutdownWorker = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', shutdownWorker);
  process.on('SIGINT', shutdownWorker);
}
