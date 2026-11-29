# Roteamento Nginx de APIs (`/api/works` vs `nox-api`)

## Arquitetura em Produção

```
Cloudflare Tunnel -> Nginx (127.0.0.1:8080, /etc/nginx/sites-available/nox-origem)
  ├── Rotas SvelteKit explícitas (location = / ..., ~ ...) -> http://127.0.0.1:4322 (nox-web-legado.service)
  ├── /api/ (demais endpoints REST/Fastify)                  -> http://127.0.0.1:3000 (nox-api.service)
  ├── /media/, /midia/                                       -> http://127.0.0.1:3000 (nox-api.service)
  └── /                                                      -> http://127.0.0.1:4322 (nox-web-legado.service)
```

## Causa Raiz do Bug em `/api/works`

- O endpoint `GET /api/works` (consumido por `WorkShelf.svelte` no botão **"Ver mais"** da Home) é implementado em SvelteKit (`src/routes/api/works/+server.ts`, porta `127.0.0.1:4322`).
- Anteriormente, `nox-origem` possuía apenas `location ~ "^/api/works/[0-9a-fA-F-]{36}/rating$"` encaminhando para `127.0.0.1:4322`, mas não tinha regra para `/api/works`.
- Por precedência do Nginx, `GET /api/works?limit=1` caía no prefixo genérico `location /api/` → `http://127.0.0.1:3000` (`nox-api`), que só expõe `/api/obras` e devolvia HTTP `404` (`Route GET:/api/works?limit=1 not found`).

## Correção Versionada

- Arquivo canônico versionado: `infra/nginx/nox-origem.conf`.
- Adicionado bloco exato `location = /api/works` encaminhando para `http://127.0.0.1:4322`, com os mesmos limites de rate/conexão (`limit_req zone=nox_api burst=60 nodelay; limit_conn nox_conn 30;`), headers de proxy (`Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`) e buffers (`32k`/`64k`) das demais rotas SvelteKit.
- O modificador exato `=` garante que **apenas `/api/works`** vá ao SvelteKit `:4322`, preservando `/api/works/<uuid>/rating` (regex para `:4322`) e todas as rotas de `/api/*` do `nox-api` (`:3000`), como `/api/releases`, `/api/obras` e `/api/auth/*`.

## Validação e Implantação Segura na VPS

```bash
# 1. Backup com timestamp + SHA256
sudo cp -a /etc/nginx/sites-available/nox-origem /etc/nginx/sites-available/nox-origem.bak-api-works-$(date -u +%Y%m%d-%H%M%S)
sha256sum /etc/nginx/sites-available/nox-origem

# 2. Aplicar e validar antes de recarregar
node scripts/check-nginx-routing.mjs infra/nginx/nox-origem.conf
sudo nginx -t && sudo systemctl reload nginx
```

## Rollback

```bash
sudo cp -a /etc/nginx/sites-available/nox-origem.bak-api-works-<TS> /etc/nginx/sites-available/nox-origem
sudo nginx -t && sudo systemctl reload nginx
```
