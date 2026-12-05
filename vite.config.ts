import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

function isFsWritable(): boolean {
  try {
    fs.accessSync(process.cwd(), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const writable = isFsWritable();

// M31-009: the panel shows which build is running. Cloudflare builds expose the SHA in env; locally ask git.
function buildCommit(): string {
  const fromEnv = process.env.WORKERS_CI_COMMIT_SHA || process.env.CF_PAGES_COMMIT_SHA || process.env.GITHUB_SHA;
  if (fromEnv) return fromEnv.slice(0, 12);
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

export default defineConfig({
  ...(writable ? { cacheDir: '/tmp/vite-cache' } : {}),
  plugins: writable ? [sveltekit()] : [],
  define: { __APP_COMMIT__: JSON.stringify(buildCommit()), __APP_BUILT_AT__: JSON.stringify(new Date().toISOString()) },
  resolve: {
    alias: {
      $lib: path.resolve('./src/lib'),
      '$app/environment': path.resolve('./tests/mocks/app-environment.ts'),
      '$env/dynamic/private': path.resolve('./tests/mocks/env.ts'),
      '$env/dynamic/public': path.resolve('./tests/mocks/env.ts'),
      '$env/static/private': path.resolve('./tests/mocks/env.ts'),
      '$env/static/public': path.resolve('./tests/mocks/env.ts')
    }
  },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 25000,
    env: {
      AUTH_SECRET: 'test-secret-test-secret-test-secret-32b',
      JWT_SECRET: 'test-secret-test-secret-test-secret-32b',
      BETTER_AUTH_SECRET: 'test-secret-test-secret-test-secret-32b'
    }
  },
  server: { fs: { allow: ['tests/fixtures'] } }
});
