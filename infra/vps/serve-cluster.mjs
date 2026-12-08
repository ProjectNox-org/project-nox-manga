import cluster from 'node:cluster';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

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

  console.log(`[nox-web-cluster] primary=${process.pid} spawning workers=${WORKER_COUNT} cpus=${cpuCount}`);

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
