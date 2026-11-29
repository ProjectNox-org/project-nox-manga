#!/usr/bin/env node
/**
 * Gerenciador seguro de PostgreSQL 18 local isolado para desenvolvimento do Project Nox.
 *
 * Modos suportados:
 *   - Docker Compose (`docker compose up -d postgres`) + `npm run db:local:migrate`
 *   - PostgreSQL 18 nativo (`npm run db:local:start`, cria cluster isolado em `.local-pg/`)
 *
 * Todos os comandos validam que `DATABASE_URL` aponta exclusivamente para localhost/127.0.0.1.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { assertLocalDevDatabaseUrl, DEFAULT_LOCAL_DATABASE_URL } from './lib/dev-safety.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = path.join(ROOT, '.env');
const LOCAL_PG_DIR = path.join(ROOT, '.local-pg');
const PG_DATA_DIR = path.join(LOCAL_PG_DIR, 'data');
const PG_RUN_DIR = path.join(
  os.tmpdir(),
  `nox-pg-${crypto.createHash('sha1').update(ROOT).digest('hex').slice(0, 8)}`
);
const PG_LOG_FILE = path.join(LOCAL_PG_DIR, 'postgres.log');
const MIGRATIONS_DIR = path.join(ROOT, 'supabase', 'migrations');
const YUGABYTE_MIGRATIONS_DIR = path.join(ROOT, 'yugabyte', 'migrations');

if (fs.existsSync(ENV_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_PATH);
}

const command = process.argv[2] || 'status';
const flags = new Set(process.argv.slice(3));
const databaseUrl = process.env.DATABASE_URL || DEFAULT_LOCAL_DATABASE_URL;

function runBinary(bin, args, options = {}) {
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    ...options
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      throw new Error(
        `Binário "${bin}" não encontrado no PATH. Instale PostgreSQL 18 localmente ou utilize "docker compose up -d postgres".`
      );
    }
    throw result.error;
  }
  if (result.status !== 0) {
    const details = options.capture ? `\n${result.stderr || result.stdout || ''}`.trim() : '';
    throw new Error(`Falha ao executar ${bin} ${args.join(' ')} (exit ${result.status})${details ? `: ${details}` : ''}`);
  }
  return result;
}

function getPgConfigFromUrl(urlString) {
  const parsed = assertLocalDevDatabaseUrl(urlString);
  return {
    host: (parsed.hostname || '127.0.0.1').replace(/^\[|\]$/g, ''),
    port: Number(parsed.port || 54329),
    user: decodeURIComponent(parsed.username || 'nox_dev'),
    password: decodeURIComponent(parsed.password || 'nox_dev_local'),
    database: parsed.pathname.replace(/^\//, '') || 'project_nox_dev'
  };
}

function isLocalPgRunning() {
  if (!fs.existsSync(path.join(PG_DATA_DIR, 'PG_VERSION'))) return false;
  const res = spawnSync('pg_ctl', ['-D', PG_DATA_DIR, 'status'], { encoding: 'utf8' });
  return res.status === 0;
}

async function startLocalPostgres() {
  const cfg = getPgConfigFromUrl(databaseUrl);
  if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.host)) {
    throw new Error(`db:local:start gerencia apenas clusters locais em 127.0.0.1/localhost (atual: ${cfg.host}).`);
  }

  fs.mkdirSync(PG_RUN_DIR, { recursive: true });

  if (!fs.existsSync(path.join(PG_DATA_DIR, 'PG_VERSION'))) {
    console.log(`[dev-db] Inicializando cluster PostgreSQL local em ${PG_DATA_DIR} (usuário: ${cfg.user})...`);
    runBinary('initdb', [
      '-D',
      PG_DATA_DIR,
      '-U',
      cfg.user,
      '--auth=trust',
      '--encoding=UTF8',
      '--locale=C'
    ]);

    const confPath = path.join(PG_DATA_DIR, 'postgresql.conf');
    const socketLine =
      process.platform === 'win32'
        ? ''
        : `unix_socket_directories = '${PG_RUN_DIR.replace(/'/g, "''")}'`;
    fs.appendFileSync(
      confPath,
      [
        '',
        '# Project Nox local isolated dev settings',
        `listen_addresses = '127.0.0.1'`,
        `port = ${cfg.port}`,
        ...(socketLine ? [socketLine] : []),
        'max_connections = 50',
        'shared_buffers = 128MB',
        ''
      ].join('\n')
    );
  }

  if (isLocalPgRunning()) {
    console.log(`[dev-db] Cluster PostgreSQL local já está em execução em ${cfg.host}:${cfg.port}.`);
  } else {
    console.log(`[dev-db] Iniciando PostgreSQL local em ${cfg.host}:${cfg.port}...`);
    runBinary('pg_ctl', ['-D', PG_DATA_DIR, '-l', PG_LOG_FILE, '-w', 'start']);
  }

  // Garante existência do role/banco configurados na DATABASE_URL
  const adminClient = new pg.Client({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: 'postgres'
  });

  await adminClient.connect();
  try {
    const dbExists = await adminClient.query('SELECT 1 FROM pg_database WHERE datname = $1;', [cfg.database]);
    if (dbExists.rowCount === 0) {
      const safeDb = cfg.database.replace(/"/g, '""');
      await adminClient.query(`CREATE DATABASE "${safeDb}";`);
      console.log(`[dev-db] Banco "${cfg.database}" criado.`);
    }
  } finally {
    await adminClient.end();
  }
}

function stopLocalPostgres() {
  if (!fs.existsSync(path.join(PG_DATA_DIR, 'PG_VERSION'))) {
    console.log('[dev-db] Nenhum cluster nativo inicializado em .local-pg/.');
    return;
  }
  if (!isLocalPgRunning()) {
    console.log('[dev-db] Cluster nativo já está parado.');
    return;
  }
  runBinary('pg_ctl', ['-D', PG_DATA_DIR, '-m', 'fast', '-w', 'stop']);
  console.log('[dev-db] Cluster PostgreSQL local encerrado.');
}

async function withDevClient(fn) {
  assertLocalDevDatabaseUrl(databaseUrl);
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function ensureBootstrapPrerequisites(client) {
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
        CREATE ROLE nox_app NOLOGIN;
      END IF;
    END $$;

    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
    CREATE EXTENSION IF NOT EXISTS unaccent;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS storage;

    CREATE TABLE IF NOT EXISTS auth.users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text UNIQUE,
      encrypted_password text,
      email_confirmed_at timestamptz,
      raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
      raw_app_meta_data jsonb DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE OR REPLACE FUNCTION auth.uid()
    RETURNS uuid
    LANGUAGE sql
    STABLE
    AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;

    CREATE TABLE IF NOT EXISTS storage.buckets (
      id text PRIMARY KEY,
      name text,
      public boolean,
      file_size_limit bigint,
      allowed_mime_types text[]
    );

    GRANT USAGE ON SCHEMA public, auth TO anon, authenticated;
    GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;

    CREATE TABLE IF NOT EXISTS public.nox_dev_migrations (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

function sanitizeMigrationSql(sql) {
  // Alguns arquivos possuem CREATE INDEX CONCURRENTLY dentro de scripts multi-comando;
  // em ambiente de desenvolvimento local removemos CONCURRENTLY para execução determinística.
  return sql.replace(/\bCONCURRENTLY\b/gi, '');
}

async function runMigrations() {
  await withDevClient(async (client) => {
    await ensureBootstrapPrerequisites(client);

    const appliedRes = await client.query('SELECT filename, checksum FROM public.nox_dev_migrations;');
    const appliedMap = new Map(appliedRes.rows.map((row) => [row.filename, row.checksum]));

    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d+_[a-z0-9_]+\.sql$/i.test(name))
      .sort();

    let appliedCount = 0;
    for (const file of files) {
      const fullPath = path.join(MIGRATIONS_DIR, file);
      const rawSql = fs.readFileSync(fullPath, 'utf8');
      const checksum = crypto.createHash('sha256').update(rawSql).digest('hex');

      if (appliedMap.has(file)) {
        continue;
      }

      const sql = sanitizeMigrationSql(rawSql);
      try {
        await client.query(sql);
      } catch (err) {
        // Garante que nenhuma transação aberta pela própria migration fique pendente antes de reportar erro
        await client.query('ROLLBACK').catch(() => {
          /* ignora rollback se não houver transação ativa */
        });
        throw new Error(`Falha na migration ${file}: ${err.message}`, { cause: err });
      }

      await client.query(
        'INSERT INTO public.nox_dev_migrations (filename, checksum) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING;',
        [file, checksum]
      );
      appliedCount += 1;
    }

    // Garante compatibilidade adicional de handles reservados (proveniente de yugabyte/migrations/20261004020000)
    const authHandlesPath = path.join(YUGABYTE_MIGRATIONS_DIR, '20261004020000_auth_handles_ysql.sql');
    if (fs.existsSync(authHandlesPath) && !appliedMap.has('yugabyte:20261004020000_auth_handles_ysql.sql')) {
      const handlesSql = fs.readFileSync(authHandlesPath, 'utf8');
      const checksum = crypto.createHash('sha256').update(handlesSql).digest('hex');
      await client.query(handlesSql);
      await client.query(
        'INSERT INTO public.nox_dev_migrations (filename, checksum) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING;',
        ['yugabyte:20261004020000_auth_handles_ysql.sql', checksum]
      );
    }

    console.log(
      `[dev-db] Migrations concluídas. Aplicadas agora: ${appliedCount}. Total registrado: ${files.length}.`
    );
  });
}

async function seedDevFixtures() {
  await withDevClient(async (client) => {
    const devPassword = process.env.NOX_DEV_USER_PASSWORD || 'NoxDevLocal123!';
    const demoUsers = [
      {
        id: '10000000-0000-4000-8000-000000000001',
        email: 'admin.dev@example.invalid',
        username: 'admin_dev',
        displayName: 'Admin Dev (Local)',
        role: 'ADMIN',
        xp: 1200
      },
      {
        id: '10000000-0000-4000-8000-000000000002',
        email: 'editor.dev@example.invalid',
        username: 'editor_dev',
        displayName: 'Editor Dev (Local)',
        role: 'EDITOR',
        xp: 450
      },
      {
        id: '10000000-0000-4000-8000-000000000003',
        email: 'leitor.dev@example.invalid',
        username: 'leitor_dev',
        displayName: 'Leitor Dev (Local)',
        role: 'USER',
        xp: 150
      }
    ];

    await client.query('BEGIN');
    try {
      for (const u of demoUsers) {
        await client.query(
          `INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, raw_app_meta_data)
           VALUES ($1, $2, crypt($3, gen_salt('bf', 10)), now(), $4::jsonb, '{"provider":"email","providers":["email"]}'::jsonb)
           ON CONFLICT (id) DO UPDATE
             SET email = EXCLUDED.email,
                 email_confirmed_at = COALESCE(auth.users.email_confirmed_at, EXCLUDED.email_confirmed_at);`,
          [u.id, u.email, devPassword, JSON.stringify({ username: u.username, display_name: u.displayName })]
        );

        await client.query(
          `INSERT INTO public.members (id, username, display_name, bio, xp)
           VALUES ($1, $2, $3, 'Conta fictícia exclusiva para desenvolvimento local.', $4)
           ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name;`,
          [u.id, u.username, u.displayName, u.xp]
        );

        await client.query(
          `INSERT INTO public.access_roles (user_id, role, suspended)
           VALUES ($1, $2, false)
           ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, suspended = false;`,
          [u.id, u.role]
        );
      }

      const tags = [
        { id: '20000000-0000-4000-8000-000000000001', name: 'Ação', slug: 'acao', kind: 'GENRE' },
        { id: '20000000-0000-4000-8000-000000000002', name: 'Fantasia', slug: 'fantasia', kind: 'GENRE' },
        { id: '20000000-0000-4000-8000-000000000003', name: 'Mistério', slug: 'misterio', kind: 'GENRE' },
        { id: '20000000-0000-4000-8000-000000000004', name: 'Protagonista Estrategista', slug: 'protagonista-estrategista', kind: 'TAG' }
      ];

      for (const tag of tags) {
        await client.query(
          `INSERT INTO public.tags (id, name, slug, kind)
           SELECT $1::uuid, $2::text, $3::text, $4::text
           WHERE NOT EXISTS (
             SELECT 1 FROM public.tags WHERE slug = $3::text OR lower(name) = lower($2::text)
           );`,
          [tag.id, tag.name, tag.slug, tag.kind]
        );
      }

      const works = [
        {
          id: '30000000-0000-4000-8000-000000000001',
          slug: 'cronicas-do-eclipse-lunar',
          title: 'Crônicas do Eclipse Lunar',
          aliases: ['Lunar Eclipse Chronicles', 'Gesshoku Senki'],
          synopsis: 'Obra fictícia de exemplo para testes locais do catálogo e leitor do Project Nox.',
          author: 'Autor Demo',
          artist: 'Artista Demo',
          kind: 'MANHWA',
          status: 'ONGOING',
          year: 2026,
          ageRating: 12,
          featured: true
        },
        {
          id: '30000000-0000-4000-8000-000000000002',
          slug: 'observatorio-das-estrelas-partidas',
          title: 'Observatório das Estrelas Partidas',
          aliases: ['Broken Stars Observatory'],
          synopsis: 'Segunda obra fictícia de demonstração com foco em filtros, busca por alias e histórico.',
          author: 'Estúdio Exemplo',
          artist: 'Estúdio Exemplo',
          kind: 'MANGA',
          status: 'COMPLETED',
          year: 2025,
          ageRating: 14,
          featured: false
        }
      ];

      for (const w of works) {
        await client.query(
          `INSERT INTO public.works (
             id, slug, title, aliases, synopsis, description, author, artist,
             kind, status, year, age_rating, published, featured
           )
           VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, true, $12)
           ON CONFLICT (id) DO UPDATE
             SET title = EXCLUDED.title,
                 aliases = EXCLUDED.aliases,
                 published = true;`,
          [
            w.id,
            w.slug,
            w.title,
            w.aliases,
            w.synopsis,
            w.author,
            w.artist,
            w.kind,
            w.status,
            w.year,
            w.ageRating,
            w.featured
          ]
        );
      }

      await client.query(
        `INSERT INTO public.work_tags (work_id, tag_id)
         SELECT w.id, t.id
         FROM public.works w
         CROSS JOIN public.tags t
         WHERE w.id IN ('30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002')
           AND t.slug IN ('acao', 'fantasia', 'misterio')
         ON CONFLICT DO NOTHING;`
      );

      const chapters = [
        {
          id: '40000000-0000-4000-8000-000000000001',
          workId: '30000000-0000-4000-8000-000000000001',
          number: 1,
          title: 'O Primeiro Sinal'
        },
        {
          id: '40000000-0000-4000-8000-000000000002',
          workId: '30000000-0000-4000-8000-000000000001',
          number: 2,
          title: 'Sob a Lua Negra'
        },
        {
          id: '40000000-0000-4000-8000-000000000003',
          workId: '30000000-0000-4000-8000-000000000002',
          number: 1,
          title: 'Lentes de Obsidiana'
        }
      ];

      for (const ch of chapters) {
        await client.query(
          `INSERT INTO public.chapters (
             id, work_id, number, display_number, canonical_chapter_key, chapter_order_key,
             title, published_at
           )
           VALUES ($1::uuid, $2::uuid, $3::numeric, $4::text, $4::text, $3::numeric, $5::text, now())
           ON CONFLICT (id) DO NOTHING;`,
          [ch.id, ch.workId, ch.number, String(ch.number), ch.title]
        );
      }

      await client.query(
        `INSERT INTO public.scans (id, name, slug, description, status, is_official)
         VALUES (
           '50000000-0000-4000-8000-000000000001',
           'Nox Dev Scan',
           'nox-dev-scan',
           'Scan fictícia de exemplo para testes locais do ecossistema de scans.',
           'ACTIVE',
           false
         )
         ON CONFLICT (id) DO NOTHING;`
      );

      await client.query('COMMIT');
      console.log('[dev-db] Dados fictícios de desenvolvimento inseridos com sucesso.');
      console.log('[dev-db] Contas locais de teste: admin.dev@example.invalid, editor.dev@example.invalid, leitor.dev@example.invalid');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  });
}

async function resetLocalDatabase() {
  if (!flags.has('--yes') && process.env.NOX_DEV_RESET_CONFIRM !== '1') {
    throw new Error(
      'Confirmação obrigatória para resetar o banco local: passe --yes (ex.: npm run db:local:reset -- --yes).'
    );
  }
  await withDevClient(async (client) => {
    console.log('[dev-db] Limpando schemas locais (public, auth, storage)...');
    await client.query(`
      DROP SCHEMA IF EXISTS public CASCADE;
      DROP SCHEMA IF EXISTS auth CASCADE;
      DROP SCHEMA IF EXISTS storage CASCADE;
      CREATE SCHEMA public;
    `);
  });
  await runMigrations();
  await seedDevFixtures();
}

async function printStatus() {
  const cfg = getPgConfigFromUrl(databaseUrl);
  console.log(`[dev-db] Target local: ${cfg.host}:${cfg.port}/${cfg.database} (usuário: ${cfg.user})`);
  console.log(`[dev-db] Cluster nativo (.local-pg): ${isLocalPgRunning() ? 'EM EXECUÇÃO' : 'parado / não usado'}`);
  try {
    await withDevClient(async (client) => {
      const verRes = await client.query('SHOW server_version;');
      const migExists = await client.query("SELECT to_regclass('public.nox_dev_migrations') AS t;");
      let migCount = 0;
      let worksCount = 0;
      let chaptersCount = 0;
      let membersCount = 0;
      if (migExists.rows[0]?.t) {
        const m = await client.query('SELECT count(*)::int AS n FROM public.nox_dev_migrations;');
        const w = await client.query('SELECT count(*)::int AS n FROM public.works;').catch(() => ({ rows: [{ n: 0 }] }));
        const c = await client.query('SELECT count(*)::int AS n FROM public.chapters;').catch(() => ({ rows: [{ n: 0 }] }));
        const u = await client.query('SELECT count(*)::int AS n FROM public.members;').catch(() => ({ rows: [{ n: 0 }] }));
        migCount = m.rows[0].n;
        worksCount = w.rows[0].n;
        chaptersCount = c.rows[0].n;
        membersCount = u.rows[0].n;
      }
      console.log(`[dev-db] Conexão OK — PostgreSQL ${verRes.rows[0].server_version}`);
      console.log(
        `[dev-db] Migrations registradas: ${migCount} | Obras: ${worksCount} | Capítulos: ${chaptersCount} | Membros: ${membersCount}`
      );
    });
  } catch (err) {
    console.log(`[dev-db] Banco indisponível no momento: ${err.message}`);
    process.exitCode = 1;
  }
}

function initEnvFile() {
  const examplePath = path.join(ROOT, '.env.example');
  if (!fs.existsSync(examplePath)) {
    throw new Error('.env.example não encontrado na raiz do repositório.');
  }
  if (fs.existsSync(ENV_PATH)) {
    console.log('[dev-db] Arquivo .env já existe; nenhuma sobrescrita realizada.');
    return;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  const content = fs
    .readFileSync(examplePath, 'utf8')
    .replace(/^AUTH_SECRET=.*$/m, `AUTH_SECRET=${secret}`)
    .replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret}`);
  fs.writeFileSync(ENV_PATH, content, { mode: 0o600 });
  console.log('[dev-db] Arquivo .env criado a partir de .env.example com segredo local aleatório.');
}

async function main() {
  switch (command) {
    case 'init-env':
      initEnvFile();
      break;
    case 'start':
      await startLocalPostgres();
      break;
    case 'stop':
      stopLocalPostgres();
      break;
    case 'migrate':
      await runMigrations();
      break;
    case 'seed':
      await seedDevFixtures();
      break;
    case 'reset':
      await resetLocalDatabase();
      break;
    case 'status':
      await printStatus();
      break;
    default:
      console.error(`Comando desconhecido: ${command}. Use: init-env | start | stop | migrate | seed | reset --yes | status`);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[dev-db] ERRO:', err.message);
  process.exitCode = 1;
});
