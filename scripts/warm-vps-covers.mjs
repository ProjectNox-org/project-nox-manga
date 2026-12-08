#!/usr/bin/env node
/**
 * Proactive cover & variant warmer for Project Nox VPS.
 * Queries top published covers (Hero, Recent Releases, Trending/Popular, Catalog, Adult),
 * skips entries already materialized on disk in VARIANT_DIR, and paces requests politely
 * across Telegram storage bots without causing 429 FloodWait or interrupting live users.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const LIMIT = Math.max(10, Math.min(10000, Number(process.env.NOX_WARM_LIMIT || process.argv[2] || 2000)));
const CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.NOX_WARM_CONCURRENCY || 4)));
const PACE_MS = Math.max(50, Number(process.env.NOX_WARM_PACE_MS || 120));
const API_BASE = (process.env.NOX_API_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const NGINX_BASE = (process.env.NOX_NGINX_BASE || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const VARIANT_DIR = process.env.NOX_MEDIA_VARIANT_DIR || '/srv/project-nox/shared/cache/media-variants';
const DATABASE_URL = process.env.DATABASE_URL || '';
const WIDTHS = [192, 325, 650];

if (!DATABASE_URL) {
  console.error('[warm-vps-covers] Missing DATABASE_URL');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });

async function hasVariantOnDisk(id, sha, w) {
  const key = `${id}-${(sha || 'nosha').slice(0, 16)}-w${w}.webp`;
  const fp = path.join(VARIANT_DIR, key.slice(0, 2), key);
  try {
    const st = await fsp.stat(fp);
    return st.size > 0;
  } catch {
    return false;
  }
}

async function main() {
  const tStart = Date.now();
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (w.cover_id)
            w.cover_id::text AS id,
            m.sha256,
            m.bot_reference,
            COALESCE(w.latest_chapter_published_at, w.updated_at, w.first_published_at) AS sort_ts,
            w.views_total
       FROM public.works w
       JOIN public.media m ON m.id = w.cover_id
      WHERE w.published = true
        AND w.cover_id IS NOT NULL
        AND m.storage_ready = true
        AND m.status IN ('ACTIVE', 'READY')
        AND m.access_class = 'PUBLIC'
        AND m.mime LIKE 'image/%'
        AND m.mime <> 'image/gif'
      ORDER BY w.cover_id, w.views_total DESC NULLS LAST`,
    []
  );

  rows.sort((a, b) => {
    const tDiff = new Date(b.sort_ts || 0).getTime() - new Date(a.sort_ts || 0).getTime();
    if (Math.abs(tDiff) > 7 * 86400_000) return tDiff;
    return Number(b.views_total || 0) - Number(a.views_total || 0);
  });

  const targetRows = rows.slice(0, LIMIT);
  let alreadyWarm = 0;
  const todo = [];

  for (const row of targetRows) {
    const checks = await Promise.all(WIDTHS.map((w) => hasVariantOnDisk(row.id, row.sha256, w)));
    if (checks.every(Boolean)) {
      alreadyWarm += 1;
    } else {
      todo.push(row);
    }
  }

  console.log(
    JSON.stringify({
      phase: 'plan',
      totalPublishedCovers: rows.length,
      requestedLimit: LIMIT,
      alreadyWarm,
      toWarm: todo.length,
      concurrency: CONCURRENCY
    })
  );

  let okCount = 0;
  let errCount = 0;
  let idx = 0;
  const botNextAt = new Map();

  async function paceBot(botRef) {
    const key = botRef || 'default';
    const now = Date.now();
    const waitUntil = botNextAt.get(key) || 0;
    botNextAt.set(key, Math.max(now, waitUntil) + PACE_MS);
    if (waitUntil > now) {
      await new Promise((r) => setTimeout(r, waitUntil - now));
    }
  }

  async function worker() {
    while (idx < todo.length) {
      const i = idx++;
      const item = todo[i];
      await paceBot(item.bot_reference);
      try {
        // First trigger /midia/:id?w=325&warm=1 which warms w=192,325,650 in background queue
        let itemOk = true;
        for (const w of WIDTHS) {
          const q = w === 325 ? `?w=${w}&warm=1` : `?w=${w}`;
          const res = await fetch(`${API_BASE}/midia/${item.id}${q}`, {
            signal: AbortSignal.timeout(15_000)
          });
          if (!res.ok) {
            itemOk = false;
            await res.body?.cancel().catch(() => {});
            break;
          }
          await res.body?.cancel().catch(() => {});
          // Also populate Nginx nox_media disk cache lightly for main card width 325
          if (w === 325) {
            const nr = await fetch(`${NGINX_BASE}/media/${item.id}?v=4&w=325`, {
              headers: { Host: 'projectnox.org' },
              signal: AbortSignal.timeout(5_000)
            }).catch(() => null);
            await nr?.body?.cancel().catch(() => {});
          }
        }
        if (itemOk) okCount += 1;
        else errCount += 1;
      } catch {
        errCount += 1;
      }
      if ((i + 1) % 100 === 0 || i + 1 === todo.length) {
        console.log(
          JSON.stringify({
            progress: `${i + 1}/${todo.length}`,
            okCount,
            errCount,
            elapsedSec: Number(((Date.now() - tStart) / 1000).toFixed(1))
          })
        );
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  await pool.end();
  console.log(
    JSON.stringify({
      done: true,
      alreadyWarm,
      warmedOk: okCount,
      warmedErr: errCount,
      elapsedSec: Number(((Date.now() - tStart) / 1000).toFixed(1))
    })
  );
}

main().catch((err) => {
  console.error('[warm-vps-covers] fatal:', err?.message || err);
  process.exit(1);
});
