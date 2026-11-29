<p align="center">
  <img src="https://raw.githubusercontent.com/ProjectNox-org/.github/main/assets/brand/nox-emblem.webp" alt="Emblema oficial do Project Nox" width="96" />
</p>

<h1 align="center">Project Nox · Mangá</h1>

<p align="center">
  Plataforma web de leitura e organização de mangás e quadrinhos digitais do <strong>Project Nox</strong>.
</p>

---

## Sobre o projeto

O **Project Nox Mangá** é a plataforma web do Project Nox dedicada à leitura e organização de mangás, manhwas, manhuas e webtoons diretamente pelo navegador. Este repositório reúne a aplicação frontend/BFF em **SvelteKit + TypeScript**, os módulos compartilhados de API em **`services/nox-api/`** e o schema/migrations para **PostgreSQL 18**.

Para consultar o status oficial e os links atualizados da iniciativa, acesse a [Central Oficial do Project Nox](https://projectnox-org.github.io/).

---

## Arquitetura e Tecnologias

- **Frontend e BFF:** SvelteKit 2, Svelte 5, TypeScript, Vite e `@sveltejs/adapter-cloudflare`
- **Infraestrutura de Borda:** Cloudflare Workers, Hyperdrive, Workers KV e Rate Limiting
- **Banco de Dados:** PostgreSQL 18 (OVHcloud VPS em produção; Docker Compose ou instância local isolada em desenvolvimento)
- **Serviço de API Complementar:** módulos Fastify em `services/nox-api/` executados atrás do Nginx na VPS
- **Mídia e E-mails:** shards privados via Telegram Bot API e envio transacional via Brevo (opcionais no ambiente local)
- **Testes:** Vitest, PGlite (PostgreSQL em memória para validação de RLS/SQL), Node Test Runner e Playwright

Consulte [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) para o detalhamento completo de produção, desenvolvimento e componentes legados.

---

## Pré-requisitos para Desenvolvimento Local

- **Node.js 22+** e **npm**
- **Git**
- **Docker Compose** (opcional) **ou** **PostgreSQL 18** instalado localmente

---

## Instalação Rápida e Execução Local

Você **não** precisa de acesso à VPS, credenciais de produção ou tokens externos para rodar o site, as APIs SvelteKit e os testes localmente:

```bash
# 1. Clone o repositório e instale as dependências
git clone https://github.com/ProjectNox-org/project-nox-manga.git
cd project-nox-manga
npm ci

# 2. Gere o arquivo .env local com segredo aleatório
npm run dev:init-env

# 3. Suba o PostgreSQL 18 local isolado (escolha uma opção)
npm run db:local:start          # Opção A: PostgreSQL 18 nativo em .local-pg/
# docker compose up -d postgres # Opção B: Docker Compose (porta 54329)

# 4. Aplique as migrations e popule dados fictícios de teste
npm run db:local:migrate
npm run db:local:seed

# 5. Inicie o frontend e as APIs SvelteKit em http://127.0.0.1:5173
npm run dev
```

Para executar a suíte principal de verificações locais:

```bash
npm test              # Testes unitários e de integração (Vitest)
npm run db:test       # Segurança SQL, RLS e limites em PGlite
npm run test:api      # Testes de services/nox-api
npm run test:secrets  # Auditoria contra exposição de segredos
npm run build         # Build de produção
```

---

## Documentação Completa

- [**Guia de Desenvolvimento Local**](docs/LOCAL_DEVELOPMENT.md) — Linux, macOS e Windows, Docker/PostgreSQL nativo, mocks locais, testes e solução de problemas.
- [**Arquitetura do Sistema**](docs/ARCHITECTURE.md) — Frontend, backend, PostgreSQL 18, Cloudflare, VPS, `nox-api`, Importer e mapa de código ativo vs. legado.
- [**Guia de Contribuição**](CONTRIBUTING.md) — Fluxo de branches, commits, Pull Requests, testes obrigatórios e regras de segurança.
- [**API Pública v1 e Contrato Editorial**](docs/API.md) — Endpoints públicos de leitura (`/api/v1/*`) e separação editorial.
- [**Invariantes de Performance e Banco**](AGENTS.md) — Regras obrigatórias de queries SQL, sessão e cache.

---

## O papel do Project Nox Importer

O ecossistema de leitura é composto por projetos independentes:

- **Project Nox Mangá:** plataforma web usada pelo leitor para explorar obras, gerenciar biblioteca/progresso e ler capítulos.
- [**Project Nox Importer**](https://github.com/ProjectNox-org/project-nox-importer): serviço externo dedicado à coleta, validação e organização de conteúdo no catálogo.

> **Fontes configuradas → Project Nox Importer → Catálogo da plataforma → Leitor web**

Esse desacoplamento permite que a atualização do acervo ocorra em segundo plano sem sobrecarregar a camada web pública.

---

## Como Contribuir

Contribuições são muito bem-vindas! Siga o fluxo:

1. Leia [`CONTRIBUTING.md`](CONTRIBUTING.md) e [`docs/LOCAL_DEVELOPMENT.md`](docs/LOCAL_DEVELOPMENT.md).
2. Faça um fork ou crie uma branch a partir da `main`.
3. Implemente e valide suas alterações usando apenas o banco local isolado e dados fictícios.
4. Abra um Pull Request descrevendo as mudanças e os testes executados.

---

## Projetos relacionados

- [**Central Oficial do Project Nox**](https://projectnox-org.github.io/) — Portal institucional, diretório completo de projetos e status atualizado de disponibilidade.
- [**Project Nox Importer**](https://github.com/ProjectNox-org/project-nox-importer) — Serviço independente de coleta, validação e organização do catálogo.
- [**Extensões de Mangá**](https://github.com/ProjectNox-org/manga-extensoes) — Catálogo oficial de distribuição gratuita de extensões para aplicativos compatíveis.
- [**Código-fonte das Extensões de Mangá**](https://github.com/ProjectNox-org/manga-fonte-extensoes) — Repositório de desenvolvimento e compilação das extensões de mangá.

---

## Licença e Copyright

Desenvolvido e mantido por **Project Nox Contributors & Awerkori** (veja [`NOTICE`](NOTICE)).

Este software é licenciado sob a **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)** — consulte [`LICENSE`](LICENSE) para o texto integral e [`NOTICE`](NOTICE) para atribuições e avisos aplicáveis:

- O uso, estudo, modificação e redistribuição do código-fonte observam os termos da GNU AGPL-3.0, incluindo a disponibilização do Código-Fonte Correspondente conforme exigido pela licença (como previsto na Seção 13 para versões modificadas operadas com interação remota por rede).
- A licença aplica-se exclusivamente ao software e **não** concede direitos sobre mangás, imagens, traduções ou quaisquer obras intelectuais de terceiros.
- Conforme a Seção 7(e) da AGPL-3.0, os nomes e marcas **"Project Nox"** e **"Awerkori"** identificam a origem do projeto e não autorizam insinuar endosso ou representação oficial sem autorização prévia por escrito.

```text
Copyright (C) 2026 Project Nox Contributors & Awerkori
Licensed under the GNU Affero General Public License, Version 3.0 (AGPL-3.0-only).
```
