# Guia de Desenvolvimento Local

Este guia permite que qualquer colaborador clone o **Project Nox Mangá**, configure um ambiente local isolado com **PostgreSQL 18**, rode o frontend e as APIs SvelteKit, execute testes e abra Pull Requests **sem precisar de acesso à VPS, credenciais privadas ou dados de produção**.

---

## 1. Pré-requisitos

### Comuns a todos os sistemas
- **Git**
- **Node.js 22+** e **npm** (o CI utiliza Node 22)
- **PostgreSQL 18** por uma das duas opções abaixo:
  - **Opção A (recomendada pela portabilidade):** Docker Desktop / Docker Engine com `docker compose`
  - **Opção B (sem Docker):** PostgreSQL 18 instalado localmente (`initdb`, `pg_ctl`, `psql` no `PATH`)

### Notas por sistema operacional

- **Linux (Ubuntu/Debian/Arch/Fedora):** Docker Engine ou pacote `postgresql` 18 nativo funcionam diretamente no terminal.
- **macOS:** Instale Node 22 (`brew install node@22`) e escolha Docker Desktop ou `brew install postgresql@18` (garanta `postgresql@18/bin` no `PATH` se optar pelo modo nativo).
- **Windows:** Recomenda-se **WSL2 (Ubuntu)** com Node 22 e Docker Desktop (integração WSL2 habilitada) ou PostgreSQL 18 para Windows no `PATH`. Os scripts `npm run db:local:*` são escritos em Node.js puro e evitam dependência de bash.

---

## 2. Passo a Passo Inicial

### 2.1. Clonar o repositório e instalar dependências

```bash
git clone https://github.com/ProjectNox-org/project-nox-manga.git
cd project-nox-manga
npm ci
```

### 2.2. Configurar variáveis de ambiente locais

Gere o arquivo `.env` a partir de `.env.example` com um segredo local aleatório (`AUTH_SECRET` e `JWT_SECRET`):

```bash
npm run dev:init-env
```

Se preferir fazer manualmente:

```bash
cp .env.example .env
# Gere um segredo local aleatório (32+ bytes) e preencha AUTH_SECRET e JWT_SECRET no .env:
openssl rand -hex 32
```

> **Importante:** O arquivo `.env` está protegido pelo `.gitignore`. Nunca versione `.env` nem cole nele senhas do PostgreSQL de produção, chaves da Brevo ou tokens do Telegram.

---

## 3. Inicializar o PostgreSQL 18 Local Isolado

Os scripts locais validam automaticamente a `DATABASE_URL` por meio de `scripts/lib/dev-safety.mjs` e **bloqueiam qualquer execução contra hosts não locais** (`127.0.0.1` / `localhost` / `postgres` apenas).

Por padrão, o ambiente usa:
`postgresql://nox_dev:nox_dev_local@127.0.0.1:54329/project_nox_dev`

A porta `54329` foi escolhida para não conflitar com um PostgreSQL já existente na porta `5432`.

### Opção A — Com Docker Compose (opcional)

```bash
docker compose up -d postgres
```

Para parar depois:

```bash
docker compose down
```

### Opção B — Com PostgreSQL 18 nativo (sem Docker)

Cria e inicia um cluster isolado dentro de `.local-pg/` (ignorado pelo Git):

```bash
npm run db:local:start
```

Para parar depois:

```bash
npm run db:local:stop
```

### 3.1. Executar migrations e popular dados fictícios

Com o PostgreSQL local em execução (via Docker Compose ou `db:local:start`):

```bash
npm run db:local:migrate
npm run db:local:seed
npm run db:local:status
```

O comando `db:local:seed` cria apenas **dados fictícios** de demonstração:

- **Obras de exemplo:** *Crônicas do Eclipse Lunar* (`cronicas-do-eclipse-lunar`) e *Observatório das Estrelas Partidas* (`observatorio-das-estrelas-partidas`), com capítulos publicados e tags.
- **Scan fictícia:** `Nox Dev Scan` (`nox-dev-scan`).
- **Contas de teste pré-confirmadas** (senha padrão local: `NoxDevLocal123!`, customizável via `NOX_DEV_USER_PASSWORD`):
  - `admin.dev@example.invalid` (papel `ADMIN`)
  - `editor.dev@example.invalid` (papel `EDITOR`)
  - `leitor.dev@example.invalid` (papel `USER`)

Para zerar e recriar o banco local do zero (exige confirmação explícita `--yes`):

```bash
npm run db:local:reset -- --yes
```

---

## 4. Executar o Frontend e as APIs

### 4.1. Aplicação Web e APIs SvelteKit

```bash
npm run dev
```

A aplicação ficará disponível em `http://127.0.0.1:5173`.

Nesse modo:
- O frontend SvelteKit e todas as rotas em `src/routes/api/*` sobem juntos no servidor Vite/Node.
- `src/hooks.server.ts` injeta `DATABASE_URL` no contexto `platform.env.HYPERDRIVE`, permitindo testar páginas SSR, catálogo, busca, login/cadastro, biblioteca, histórico, conquistas, comentários, rotas `/api/v1/*`, `/api/mihon/*`, `/admin/*` e `/scan/*` diretamente contra o PostgreSQL 18 local.

Endpoints úteis para verificação rápida com o servidor rodando:

```bash
curl -s http://127.0.0.1:5173/api/health?db=1
curl -s http://127.0.0.1:5173/api/v1/works
curl -s http://127.0.0.1:5173/api/mihon/catalog
```

### 4.2. Módulos `services/nox-api/`

O diretório `services/nox-api/` contém os plugins Fastify (`catalog.js`, `conquistas.js`, `mihon.js`, `scan2.js`, `servico.js`) e o módulo `search-helper.js` usados pelo serviço independente na VPS (atrás do Nginx).

Como o entrypoint completo de produção da VPS (`server.js` / systemd) não é executado pelo colaborador no fluxo padrão do site, você valida os módulos versionados em `services/nox-api/` com a suíte nativa do Node:

```bash
npm run test:api
```

---

## 5. Como Testar Autenticação e Serviços Externos sem Credenciais Privadas

| Recurso / Integração | Comportamento em desenvolvimento local | Como testar localmente |
| :--- | :--- | :--- |
| **Login, Sessão e RBAC** | **100% funcional localmente** via PostgreSQL 18 (`pgcrypto`) + JWT HS256 (`AUTH_SECRET`). | Entre em `/entrar` usando `leitor.dev@example.invalid`, `editor.dev@example.invalid` ou `admin.dev@example.invalid` com senha `NoxDevLocal123!`. |
| **Cadastro e E-mails (Brevo)** | Sem `BREVO_API_KEY`, nenhum e-mail real é enviado e `sendBrevoEmail` retorna erro controlado sem derrubar o servidor. | Para novos cadastros criados em `/cadastrar` no ambiente local, confirme o e-mail manualmente no banco local (`UPDATE auth.users SET email_confirmed_at = now() WHERE email = '...';`) ou use as contas já confirmadas do seed. |
| **Mídia e Uploads (Telegram)** | Sem `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`, uploads e downloads reais de páginas no Telegram retornam indisponibilidade controlada (`502`/`503`). | Fluxos de UI, catálogo, metadados e validações de imagem são testados via Vitest com mocks (`tests/telegram.test.ts`, `tests/telegram-runtime.test.ts`, `tests/media-*.test.ts`). |
| **Cloudflare KV / Rate Limits** | Sem `COVER_THUMBNAILS` e bindings de rate limit da Cloudflare, o modo `NOX_VPS_PLATFORM` usa rate limiter em memória para comentários e ignora KV com segurança. | Para simular runtime Workers localmente quando necessário, use `npm run build` e testes baseados em Miniflare (`tests/telegram-runtime.test.ts`). |
| **Staff Bridge / Importer Gateway** | Sem `STAFF_BRIDGE_URL` e `NOX_STORAGE_BRIDGE_TOKEN`, `/api/staff` retorna HTTP `503` controlado; o painel de saúde/snapshot lê diretamente as tabelas locais `importer_*` do PostgreSQL. | Não é necessário rodar o Importer V3 nem conectar à central Staff. |

---

## 6. Testes Automatizados e Verificações

Execute antes de abrir um Pull Request:

```bash
# 1. Testes unitários e de integração (Vitest)
npm test

# 2. Testes de segurança SQL, RLS, limites e colunas privadas em PostgreSQL em memória (PGlite)
npm run db:test

# 3. Testes unitários de services/nox-api
npm run test:api

# 4. Verificação de exposição de segredos no código e histórico Git
npm run test:secrets

# 5. ESLint nos arquivos alterados (mesmo critério do CI)
npx eslint caminho/do/arquivo1.ts caminho/do/arquivo2.svelte

# 6. Checagem de tipos (execute ANTES de `npm run build` para evitar leitura de artefatos em `.svelte-kit/output`; compare com o baseline do CI em .github/workflows/quality.yml)
npm run check

# 7. Build de produção (SvelteKit + adapter-cloudflare)
npm run build
```

### Observação sobre testes Playwright (`test:e2e` e `test:browser`)

- **Atenção:** vários specs em `tests/browser/` (`live-smoke.spec.ts`, `opengraph.spec.ts`, `visual-supreme2.spec.ts`, `capture-middle.spec.ts`, `antigravity-mobile-responsive.spec.ts`, `visual-audit.spec.ts`) usam `PUBLIC_SITE_URL` / `TEST_BASE_URL` e assumem `https://projectnox.org` (e slugs/IDs reais de produção) se essas variáveis não forem definidas. Além disso, `tests/e2e/public-profile.spec.ts` consulta um usuário real de produção (`/u/kiritsuguxs`).
- Para rodar testes Playwright de componentes localmente sem depender de dados de produção, execute specs isolados com mocks de fixture, por exemplo:

```bash
npx playwright test --config playwright.components.config.ts tests/browser/defer-image.spec.ts tests/browser/frame-registry.spec.ts tests/browser/work-shelf-error.spec.ts
```

- Para executar `tests/e2e/public.spec.ts` contra o seu servidor local (com obras/capítulos e capas reais configuradas no banco local), passe explicitamente a URL local:

```bash
PUBLIC_SITE_URL=http://127.0.0.1:5173 TEST_BASE_URL=http://127.0.0.1:5173 npx playwright test tests/e2e/public.spec.ts
```

---

## 7. Solução de Problemas Frequentes

- **`AUTH_SECRET_MISSING` ao tentar autenticar:** execute `npm run dev:init-env` ou defina `AUTH_SECRET` e `JWT_SECRET` no `.env` (mínimo 32 caracteres).
- **`db:local:start` falha com caminho de socket Unix muito longo (Linux):** `scripts/dev-db.mjs` coloca o socket em `os.tmpdir()` (`/tmp/nox-pg-...`). Caso tenha criado `.local-pg/` com versão anterior, remova apenas `.local-pg/` e execute `npm run db:local:start` novamente.
- **Porta `54329` ocupada (Docker Compose ou cluster nativo):** caso outro serviço local ou um dos dois modos (`db:local:start` vs `docker compose`) já esteja usando `127.0.0.1:54329`, o segundo falhará ao tentar escutar na mesma porta. Pare o outro serviço (`npm run db:local:stop` ou `docker compose down`) ou altere `NOX_DEV_PG_PORT` e a porta em `DATABASE_URL` no `.env` mantendo o host `127.0.0.1`.
- **`npm run lint` global falha em arquivos antigos:** o repositório possui erros legados de lint em scripts históricos; o CI (`.github/workflows/quality.yml`) executa `npx eslint` **apenas nos arquivos modificados** no PR. Sempre valide seus arquivos alterados com `npx eslint <arquivos>`.
- **`npm run test:secrets` acusa segredo no `.env.example`:** nunca copie o segredo literal de exemplo para `.env`; use `npm run dev:init-env` ou gere um valor próprio com `openssl rand -hex 32`.
