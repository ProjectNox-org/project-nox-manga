# Arquitetura do Project Nox Mangá

Este documento descreve a arquitetura atual em operação no **Project Nox Mangá**, distinguindo os componentes ativos em produção, o ambiente de desenvolvimento local e os artefatos históricos mantidos apenas por compatibilidade ou registro técnico.

---

## 1. Visão Geral da Produção

Em produção (`https://projectnox.org`), a plataforma opera com separação clara entre entrega web na borda (Cloudflare), persistência relacional (PostgreSQL 18), serviço de API complementar na VPS (`nox-api`), ingestão assíncrona de catálogo (**Project Nox Importer**) e armazenamento externo de binários de mídia:

```text
Usuários / Leitores / Mihon
        │
        ▼
  Cloudflare Edge (DNS, WAF, Cache Rules, Rate Limit)
        │
        ├──► Cloudflare Worker (SvelteKit SSR + APIs + src/worker-wrapper.js)
        │       ├── Workers KV (COVER_THUMBNAILS / revogação de mídia)
        │       ├── Cloudflare Hyperdrive ──► PostgreSQL 18 (OVHcloud VPS)
        │       ├── Brevo API (e-mails transacionais)
        │       └── Telegram Bot API (shards privados de imagens)
        │
        └──► Nginx (VPS OVHcloud) ──► Serviço Fastify (services/nox-api)
                                          └──► PostgreSQL 18 (OVHcloud VPS)

Project Nox Importer V3 (P0 / P1 / P2 - processo externo)
        └──► PostgreSQL 18 + Telegram Shards (alimenta works/chapters/pages/media)
```

### Princípio arquitetural permanente

> **Fontes configuradas → Project Nox Importer → PostgreSQL 18 → Plataforma Web / APIs**

O **Importer V3** é um serviço independente que coleta, valida e publica obras e capítulos no banco compartilhado. O site SvelteKit e a API focam na navegação, leitura, comunidade, autenticação, conquistas e gestão editorial/scans sem acoplar a coleta à interface pública.

---

## 2. Componentes e Responsabilidades

### 2.1 Frontend e BFF (`src/`)

- **Stack:** SvelteKit 2, Svelte 5, TypeScript, Vite e `@sveltejs/adapter-cloudflare`.
- **Entrypoint Cloudflare Worker (`src/worker-wrapper.js` + `wrangler.jsonc`):**
  - Gerencia cache de borda para páginas públicas anônimas (`/`, `/catalogo`, `/lancamentos`, `/obra/[slug]`) segmentado por idade (`GUEST`, `ADULT`, `MINOR`) e preferência de blur.
  - Bypassa cache compartilhado para usuários autenticados (`nox-auth-token`) e rotas privadas (`/api/*`, `/admin/*`, `/me`, `/scan/*`).
  - Executa fast-path de entrega e revogação de mídia (`/media/[id]`) em conjunto com o KV `COVER_THUMBNAILS`.
  - Dispara cron horário (`0 * * * *`) para processamento de outbox de e-mail e manutenção.
- **Modo Node / VPS / Desenvolvimento Local (`NOX_VPS_PLATFORM` em `src/hooks.server.ts`):**
  - Quando a aplicação roda fora do runtime Cloudflare Workers (ex.: `npm run dev`, `npm run preview` ou Node na VPS), `src/hooks.server.ts` detecta a ausência de `platform.env.HYPERDRIVE` e injeta automaticamente `env.DATABASE_URL` como `HYPERDRIVE.connectionString`, além de repassar segredos (`AUTH_SECRET`, `JWT_SECRET`, `PUBLIC_SITE_URL`, etc.) e prover `COMMENT_POST_RATE_LIMITER` em memória.

### 2.2 Camada de Banco de Dados (`PostgreSQL 18`)

- **Motor em produção:** PostgreSQL 18 hospedado na VPS OVHcloud, acessado pela aplicação web via Cloudflare Hyperdrive (`platform.env.HYPERDRIVE`) ou diretamente via `DATABASE_URL` em ambiente Node/local.
- **Módulo de acesso SQL (`src/lib/server/yugabyte.ts`):**
  - Apesar do nome histórico `yugabyte.ts`, este é o módulo **ativo** de execução SQL (`executeYugabyteSql`, `withYugabyteReadSession`, `withYugabyteTransaction`, `withYugabyteLkg`).
  - Implementa multiplexing de conexões por requisição (`withYugabyteReadSession`), cache LKG (*Last-Known-Good*) com deduplicação single-flight e saneamento via `src/lib/server/data-sieve.ts`.

### 2.3 Autenticação, Sessão e RBAC (`src/lib/server/yugabyte-auth.ts` e `session-cache.ts`)

- **Mecanismo ativo:** JWT HS256 assinado e verificado com Web Crypto API (`AUTH_SECRET` / `JWT_SECRET`), armazenado no cookie `HttpOnly` `nox-auth-token`.
- **Senhas:** hash e verificação via `pgcrypto` (`crypt()` / `gen_salt('bf', 10)`) diretamente na tabela `auth.users` do PostgreSQL 18.
- **Política Supabase Zero:** tokens emitidos pelo antigo projeto Supabase (`iss` ou `ref` contendo `supabase` ou o ID legado) são explicitamente rejeitados em `yugabyte-auth.ts` e `session-cache.ts`, e cookies legados (`sb-*`) são expirados pelo servidor em `hooks.server.ts`.
- **Autorização:** papéis (`USER`, `EDITOR`, `ADMIN`, `STAFF_SITE`) e suspensão armazenados em `public.access_roles`, com checagem fail-closed nas rotas `/admin/*` e funções RPC SQL (`member_action`, `editor_action`, `owner_action`).

### 2.4 APIs do SvelteKit (`src/routes/api/`) vs. Serviço `nox-api` (`services/nox-api/`)

| Camada | Localização | Execução | Responsabilidade principal |
| :--- | :--- | :--- | :--- |
| **APIs SvelteKit** | `src/routes/api/` | Executam dentro do próprio app SvelteKit (`npm run dev` / Worker) | Health (`/api/health`), API pública v1 (`/api/v1/*`), Mihon (`/api/mihon/*`), Auth (`/api/auth/*`), ações de usuário (`/api/action`, `/api/avatar`, `/api/banner`, `/api/upload`, `/api/shop/*`, `/api/social/*`, `/api/achievements/*`), Scan workspace (`/api/scan/*`), Admin/Staff (`/api/admin/*`, `/api/staff*`) e bridges internos (`/api/internal/*`). |
| **Módulos `nox-api`** | `services/nox-api/` | Serviço Fastify independente na VPS atrás do Nginx (não é o servidor SvelteKit) | Módulos versionados neste repositório para paridade e testes: `catalog.js` (`/api/obras*`, `/api/filtros`, `/api/capitulos*`), `mihon.js` (`/api/mihon/*`), `conquistas.js` (`/api/conquistas*`), `scan2.js` (`/api/scan/*`), `servico.js` (`/api/servico/*` autenticado por HMAC-SHA256 via `NOX_SERVICO_SECRET`) e `search-helper.js` (busca com normalização de acentos e relevância). |
| **Serviços de Servidor** | `src/lib/server/` | Importados apenas no servidor SvelteKit | Pool SQL (`yugabyte.ts`), autenticação (`yugabyte-auth.ts`, `session-cache.ts`), roteamento de mídia (`storage-router.ts`, `telegram.ts`, `media-revocation.ts`, `thumbnail.ts`), e-mails (`brevo.ts`, `notifications.ts`), rate limits, Importer snapshot (`importer-snapshot.ts`), conquistas e leitura. |

### 2.5 Mídia e E-mails

- **Armazenamento de imagens (`storage-router.ts` + `telegram.ts`):** páginas de capítulos, avatares e artefatos de scan são armazenados em shards/canais privados no Telegram, enquanto metadados e dimensões ficam na tabela `public.media`. As URLs reais do bot nunca são expostas ao navegador; o proxy `/media/[id]` e `/api/media/[id]` verifica acesso e publica cabeçalhos de cache conforme a classe de acesso.
- **E-mails transacionais (`brevo.ts`):** confirmação de conta, recuperação de senha e notificações da outbox são enviadas pela API HTTP v3 da Brevo (`BREVO_API_KEY`).

### 2.6 Separação das Páginas Iniciais (`/` Normal e `/adulto` +18)

- **Estrutura compartilhada:** A Home normal (`/`) e a Home adulto (`/adulto`) compartilham o mesmo layout e componentes visuais via `src/lib/components/HomePageView.svelte` (`HeroCarousel`, `WorkShelf`, `RecentReleases`, e trilha de `Continuar Lendo`), alimentados pelo loader unificado `src/lib/server/home-loader.ts` nos modos `NORMAL` e `ADULT`.
- **Classificação centralizada:** A segregação lógica é definida em `src/lib/adult-classification.ts` (client/server) e `src/lib/server/adult-classification.ts` (`workIsAdultSql`, `workIsNormalSql`, `workModeSql`), sem duplicar registros, IDs ou históricos no PostgreSQL.
  - Obras com `content_rating = 'ADULT_18'` (ou equivalentes), `age_rating >= 18` ou tags adultas (`adulto-18`, `hentai`, `nsfw`, etc.) pertencem exclusivamente ao modo `ADULT`.
  - Obras inconsistentes (ex.: `content_rating = 'GENERAL'` com `age_rating = 18` ou tag adulta) são tratadas de forma conservadora como `ADULT` e nunca vazam para `/`. Obras com campos ausentes/corrompidos sem sinal adulto recebem classificação `AMBIGUOUS` e não aparecem na Home normal.
- **Segregação de caches e borda:**
  - `src/lib/server/home-cache.ts`, `src/lib/server/hero-discovery.ts` (`cardCacheByMode`, `lastKnownGoodByMode`), `src/lib/server/trending.ts`, `src/lib/server/yugabyte.ts` (LKG por modo) e `/api/releases` mantêm chaves totalmente isoladas entre `NORMAL` e `ADULT`.
  - `/adulto` é marcada como rota privada/não indexável em `src/hooks.server.ts` (`Cache-Control: private, no-cache, no-store, must-revalidate`, `X-Robots-Tag: noindex, nofollow`) e ignorada pelo cache compartilhado em `src/worker-wrapper.js` (`scripts/patch-worker-runtime.mjs`).
- **Controle etário e limitações conhecidas:** `src/lib/server/age-access.ts` (`resolveServerAgeStatus`) prioriza `members.age_status` do usuário autenticado (impedindo burla por cookie para contas `MINOR`) e usa o cookie `nox-age-status` para visitantes anônimos. Como visitantes anônimos ainda dependem de autodeclaração via cookie (sem verificação documental externa), o gate protege contra exposição acidental, indexação e vazamento em cache compartilhado, mas não substitui verificação de identidade caso exigida futuramente.
- **Endpoints segregados:** `/api/hero`, `/api/trending`, `/api/works` e `/api/releases` aceitam `mode=normal|adult` e bloqueiam `mode=adult` com HTTP `403` quando `resolveServerAgeStatus` não retorna `'ADULT'`.

---

## 3. O que é Ativo vs. o que é Legado

O repositório passou por três grandes fases (Supabase → YugabyteDB Aeon → PostgreSQL 18 na VPS + Cloudflare). Por isso, nomes antigos permanecem em arquivos ativos e alguns diretórios históricos foram mantidos por compatibilidade:

| Caminho | Estado atual | Papel real no projeto |
| :--- | :--- | :--- |
| `src/lib/server/yugabyte.ts` | **Ativo (produção e local)** | Cliente PostgreSQL/Hyperdrive principal. **Não remover.** |
| `src/lib/server/yugabyte-auth.ts` | **Ativo (produção e local)** | Emissão/validação de JWT HS256 e login `pgcrypto`. **Não remover.** |
| `supabase/migrations/*.sql` | **Ativo (schema canônico)** | Histórico DDL completo (2026-09 até 2026-11+), usado pelos testes PGlite (`scripts/test-database.mjs`) e pelo bootstrap local do PostgreSQL 18 (`scripts/dev-db.mjs`). **Não remover.** |
| `services/nox-api/` | **Ativo (módulos VPS)** | Módulos Fastify compartilhados e testados com `npm run test:api`. |
| `src/lib/supabase.ts` | **Legado (stub seguro)** | Exporta `getSupabaseBrowserClient(): null` para não quebrar eventuais referências antigas sem abrir conexões externas. |
| `supabase/functions/nox-public-bridge/` | **Legado (inativo)** | Edge Function Deno da antiga fase Supabase. Mantida apenas como registro histórico (ainda referenciada em `eslint.config.js`). |
| `supabase/config.toml` e `supabase/templates/` | **Legado (inativo)** | Configurações antigas de CLI/templates do Supabase. |
| `yugabyte/migrations/` e `scripts/migrate-yugabyte.mjs` | **Histórico / Operacional legado** | Migrações incrementais da fase YugabyteDB Aeon e workflow `.github/workflows/migrations.yml`. |
| `src/lib/database.types.ts` | **Legado (compatibilidade)** | Tipos gerados na fase Supabase (ignorados no ESLint). |

---

## 4. Diferenças entre Ambientes

| Aspecto | Desenvolvimento Local | Staging / Preview | Produção (`projectnox.org`) |
| :--- | :--- | :--- | :--- |
| **Banco de Dados** | PostgreSQL 18 isolado em `127.0.0.1:54329` (Docker ou nativo) ou PGlite em memória | Instância de staging isolada (sem dados reais sensíveis) | PostgreSQL 18 na VPS OVHcloud (com Importer V3 ativo) |
| **Runtime Web** | Vite dev server (`npm run dev`, Node + `NOX_VPS_PLATFORM`) | Cloudflare Worker preview (`wrangler.preview.jsonc`) | Cloudflare Worker `manga` (`wrangler.jsonc`) + Nginx/VPS |
| **Hyperdrive / KV / Rate Limit** | `DATABASE_URL` injetado como `HYPERDRIVE`; rate limiter em memória; KV opcional | Bindings de preview | Bindings reais Cloudflare Hyperdrive, KV e Rate Limits |
| **Telegram / Brevo** | Opcional / desativado (dados fictícios, contas pré-confirmadas no seed) | Credenciais dedicadas de teste | Secrets exclusivos de produção |
| **Importer V3 (P0/P1/P2)** | Não executado localmente | Opcional / isolado | Ativo continuamente na infraestrutura de produção |

---

## 5. Governança, CI/CD e Recomendações de Proteção

### Estado observado dos workflows (`.github/workflows/`)

1. **`quality.yml`:**
   - Executa em `push` e `pull_request` com `permissions: contents: read` (menor privilégio).
   - Job `verify`: roda `eslint` nos arquivos `.js/.ts/.svelte/.mjs` alterados, `svelte-check` (comparado ao baseline legado de 3500 erros), `npm test` (Vitest), `node scripts/test-database.mjs` (PGlite), `npm audit --omit=dev --audit-level=moderate`, `npm run build`, `node scripts/scan-secrets.mjs` e `git diff --check`.
   - Job `production-smoke`: roda **apenas** em `push` para `main` (nunca em Pull Requests de colaboradores), executando Playwright contra `https://projectnox.org`.
2. **`migrations.yml`:**
   - Execução manual (`workflow_dispatch`) com confirmação explícita (`APPLY_YSQL`) para migrações YSQL históricas.

### Recomendações de segurança administrativa (para mantenedores)

Sem alterar automaticamente regras da organização, recomenda-se configurar no GitHub:

1. **Branch Protection em `main`:**
   - Exigir Pull Request antes do merge com **pelo menos 1 revisão aprovadora** (`required_approving_review_count >= 1`) e descarte de aprovações obsoletas ao receber novos commits (`dismiss_stale_reviews: true`).
   - Exigir que o status check `verify` (`.github/workflows/quality.yml`) passe antes do merge.
   - Habilitar `enforce_admins` quando aplicável para evitar pushes diretos acidentais em `main`.
2. **GitHub Environments e Secrets:**
   - Manter secrets de produção (Cloudflare, VPS, Telegram, Brevo, banco) isolados em *Environments* protegidos com aprovação de mantenedor, garantindo que forks e PRs comuns nunca tenham acesso a segredos de produção.
3. **Hardening de Actions:**
   - Ativar `sha_pinning_required` ou fixar actions de terceiros (como `tj-actions/changed-files`) por commit SHA completo em vez de tag mutável (`@v44`).
