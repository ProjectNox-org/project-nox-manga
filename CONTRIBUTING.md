# Guia de Contribuição — Project Nox Mangá

Obrigado pelo interesse em contribuir com o **Project Nox Mangá**! Este guia define o fluxo oficial para colaboradores, os padrões do repositório e as regras de segurança que mantêm o ambiente de produção protegido.

---

## 1. Fluxo Oficial de Contribuição

```text
Colaborador → Fork/Clone → Branch → Desenvolvimento Local → Testes → Pull Request → Revisão → Merge Autorizado → Deploy Controlado
```

### O que você **não** precisa para contribuir
Novos colaboradores **não** precisam e **não** devem solicitar:
- Acesso SSH à VPS de produção
- Acesso ao PostgreSQL 18 de produção ou dados reais de usuários
- Permissões administrativas no GitHub ou na organização
- Tokens do Cloudflare, bots do Telegram ou chaves da Brevo de produção
- Permissão de deploy direto

Toda a rotina de desenvolvimento de frontend, backend SvelteKit, módulos de API e banco de dados pode ser executada e validada localmente em um PostgreSQL 18 isolado.

---

## 2. Configuração Inicial do Ambiente

Consulte o passo a passo detalhado (Linux, macOS e Windows) em [`docs/LOCAL_DEVELOPMENT.md`](docs/LOCAL_DEVELOPMENT.md).

Resumo rápido:

```bash
git clone https://github.com/ProjectNox-org/project-nox-manga.git
cd project-nox-manga
npm ci
npm run dev:init-env
npm run db:local:start      # ou: docker compose up -d postgres
npm run db:local:migrate
npm run db:local:seed
npm run dev
```

---

## 3. Organização dos Diretórios

| Diretório / Arquivo | Função |
| :--- | :--- |
| `src/routes/` | Páginas SvelteKit (SSR/CSR) e rotas de API (`src/routes/api/`) |
| `src/lib/` | Componentes Svelte (`src/lib/components/`), utilitários e camada servidora (`src/lib/server/`) |
| `services/nox-api/` | Módulos Fastify compartilhados com o serviço standalone da VPS (`catalog.js`, `conquistas.js`, `mihon.js`, `scan2.js`, `search-helper.js`, `servico.js`) |
| `supabase/migrations/` | Schema SQL canônico e histórico de migrations usado pelo PostgreSQL local e pelos testes PGlite |
| `yugabyte/migrations/` | Histórico incremental da fase YugabyteDB Aeon |
| `scripts/` | Scripts de banco local (`dev-db.mjs`), testes SQL (`test-database.mjs`), auditoria de segredos (`scan-secrets.mjs`) e utilitários operacionais |
| `tests/` | Suítes Vitest (`*.test.ts`), validações SQL (`rls.sql`, `limits.sql`, `private-columns.sql`), Playwright (`tests/browser/`, `tests/e2e/`) e mocks |
| `docs/` | Documentação oficial (`ARCHITECTURE.md`, `LOCAL_DEVELOPMENT.md`, `API.md`) e registros históricos |

Antes de alterar rotas, queries SQL ou arquivos em `src/lib/server/`, leia [`AGENTS.md`](AGENTS.md) e [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) para preservar os invariantes de performance, cache e segurança.

---

## 4. Padrões de Desenvolvimento

- **Escopo mínimo e objetivo:** evite alterar arquivos fora do objetivo da tarefa ou criar APIs paralelas desnecessárias.
- **Compatibilidade com Importer V3:** nunca remova ou quebre colunas, tabelas ou contratos esperados pelo `project-nox-importer` (`works`, `chapters`, `pages`, `media`, `importer_*`).
- **Invariantes SQL e Cache:** mantenha queries parametrizadas, respeite `withYugabyteReadSession`, evite queries N+1 e nunca exponha colunas privadas (`provider_key`, `source_id`, tokens) em rotas públicas.
- **Idioma:** interface voltada ao leitor em português brasileiro; código, comentários técnicos e mensagens de commit objetivos e claros.
- **Linting nos arquivos alterados:** o repositório possui erros legados em scripts antigos, portanto valide sempre todos os arquivos que você criar ou editar com `npx eslint <arquivos>`.

---

## 5. Branches, Commits e Pull Requests

1. Crie sua branch a partir da `main` atualizada:
   ```bash
   git checkout main && git pull
   git checkout -b feat/nome-da-sua-alteracao
   ```
   Prefixos recomendados: `feat/`, `fix/`, `docs/`, `chore/`, `refactor/`, `test/`.
2. Utilize commits claros seguindo o padrão **Conventional Commits**:
   - `feat(catalogo): adiciona filtro por idioma`
   - `fix(reader): corrige cálculo de progresso no capítulo`
   - `docs(contributing): atualiza instruções do banco local`
3. No Pull Request, descreva:
   - O que foi alterado e por quê
   - Quais comandos de teste foram executados localmente
   - Eventuais limitações ou dependências externas não executadas localmente

---

## 6. Testes Obrigatórios antes do PR

O workflow [`.github/workflows/quality.yml`](.github/workflows/quality.yml) valida automaticamente cada PR. Antes de enviar, execute:

```bash
npm test
npm run db:test
npm run test:api
npm run test:secrets
npx eslint <arquivos-alterados>
npm run build
git diff --check
```

---

## 7. Regras de Segurança e Proteção da Produção

1. **Nunca versione segredos:** `.env`, `.dev.vars*`, chaves privadas, tokens do Telegram, chaves da Brevo, URLs reais do banco de produção ou credenciais da VPS jamais devem entrar em commits.
2. **Banco local obrigatório:** todos os comandos de desenvolvimento e seed devem apontar apenas para `127.0.0.1` / `localhost`. Os scripts em `scripts/dev-db.mjs` bloqueiam automaticamente conexões remotas.
3. **Sem acesso direto à `main` e sem deploy em PR:** todo código entra via Pull Request revisado e aprovado por mantenedores. O deploy em produção e alterações administrativas de infraestrutura ocorrem exclusivamente por fluxo controlado dos mantenedores.
4. **Reportando vulnerabilidades:** não abra issues públicas com provas de conceito exploráveis contra produção; entre em contato diretamente com os mantenedores pelos canais oficiais da organização.
