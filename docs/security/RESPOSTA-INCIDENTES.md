# Project Nox — modelo de ameaças, resposta a incidentes e rotação de emergência

Responsável por todas as decisões: dono do projeto (Awerkori). Operadores de IA só executam com autorização registrada.
Nunca copie valores de segredos para tickets, logs, commits ou chats: registre só local e tipo.

## 1. Ativos e fronteiras de confiança

| Ativo | Onde vive | Fronteira / quem alcança |
|---|---|---|
| Site SvelteKit (release atual) | VPS 51.222.37.67, loopback, via nginx :8080 | Internet → Cloudflare (WAF/rate-limit, plano Free) → cloudflared (túnel) → nginx |
| nox-api (Fastify, `services/nox-api`) | VPS `/srv/project-nox/releases/api-01`, :3000 | mesmo caminho do site (`/api/`, `/midia/`) |
| PostgreSQL 18 (`nox`) | VPS 127.0.0.1:5432 | apps locais; Importer (Discloud) só via stunnel mTLS :443 (CN fixo, IP de origem fixo) |
| Importer | Discloud (terceiro) | role `nox_importer` com privilégio mínimo (B-073) |
| E-mail transacional | Brevo (300/dia) | só a VPS (lista de IPs autorizados da Brevo) |
| Bots Telegram (armazenamento de mídia) | tokens em `/etc/nox/legado.conf`, `/etc/nox-media/bots.conf`, env do Importer | API do Telegram |
| DNS/WAF | Cloudflare zona projectnox.org | conta Cloudflare do dono |
| Código | GitHub ProjectNox-org | PR + CI; `main` do Importer = deploy Discloud |

## 2. Riscos principais (severidade → controle)

- **Alta** — escalada no PG via SECURITY DEFINER/pg_temp → `search_path` com `pg_temp` no fim + event trigger guard (B-071).
- **Alta** — credencial do Importer em host de terceiro → menor privilégio + mTLS + IP fixo (B-073, B-068).
- **Alta** — vazamento de mídia não publicada → filtros `published` em todas as rotas (B-064).
- **Alta** — tokens Telegram/Turso no histórico do git → revogar (B-053/B-054, dono).
- **Média** — abuso de cota de e-mail → guard único de envio + sink em QA (B-075).
- **Média** — DoS de aplicação → Cloudflare + nginx `limit_req/limit_conn` + limites de corpo + rate-limit do nox-api (B-076).
- **Média** — deploy concorrente/deriva entre agentes → seção 5.

## 3. Detecção (onde olhar primeiro)

- `nox-saude.timer` (5 min): conexões PG, serviços, disco → `/var/log/nox/saude.log`.
- Alerta "mTLS PG de IP novo" (NX-SEC-0037/B-043) e heartbeat do Importer (`GET /api/releases?limit=1` a cada ~2 min no access.log do nginx).
- Erros do PG: `/var/lib/postgresql/18/main/log` (`log_error_verbosity=terse`, sem dados pessoais).
- Cloudflare: Security Events / Analytics da zona; Brevo: estatísticas de eventos (`bin/brevo-events.sh` da missão, só domínio).
- CI: workflow "Quality and security" vermelho na `main` = regressão.

## 4. Resposta

1. **Classificar**: crítica (dados de usuários expostos, RCE, credencial vazada), alta, média, baixa.
2. **Preservar evidência antes de mudar**: `journalctl -u <unit> --since …`, cópia do access.log, `pg_stat_activity`, hash dos arquivos alterados. Guardar fora de `/tmp`.
3. **Conter** (uma mudança de produção por vez, com backup e rollback prontos):
   - tráfego: regra WAF/rate-limit no Cloudflare ou `return 403` no nginx para a rota;
   - credencial: rotação (seção 6);
   - app: voltar ao release anterior (seção 5).
4. **Recuperar**: validar site, `/catalogo`, `/api/health`, `/api/releases`, `/api/mihon/catalog`, leitor, login, Importer (conexões PG + heartbeat) e e-mail (sem disparar e-mail real em teste).
5. **Comunicar**: usuários afetados quando houver dado pessoal exposto (LGPD: avaliar comunicação à ANPD e aos titulares); registrar causa, linha do tempo e correção.

## 5. Mudanças, rollback e concorrência

- Releases do site em diretórios por SHA; troca = upstream do nginx + `nginx -t` + reload (atômico). Rollback = voltar o upstream para o release anterior (manter sempre o atual e o anterior ativos).
- Build só a partir de `origin/main`: deploys concorrentes convergem para a `main` serializada pelo GitHub em vez de sobrescrever a correção do outro.
- nox-api versionado em `services/nox-api` (B-077): edite no repo, faça PR e depois copie para o api-01 com backup `*.bak-<id>` e `systemctl restart nox-api`.
- Migrações PG em `supabase/migrations` com ledger `nox_schema_migrations` (checksum sha256): nunca reaplique uma migração já registrada.
- Restore testado em 2026-12-06: dump diário → banco descartável em 112 s (RPO 24 h).

## 6. Rotação e revogação de emergência

| Segredo | Local (tipo) | Como rotacionar | Efeito colateral |
|---|---|---|---|
| Sessões de usuário | `public.member_sessions` | `UPDATE … SET revoked_at=now()` (por usuário ou todas) | logout forçado |
| Senha de role PG | `/etc/nox/postgres-roles.conf`, `/etc/nox/api.conf`, `/etc/nox/legado.conf`, env do Importer | `ALTER ROLE … PASSWORD`; atualizar arquivos; restart do serviço | Importer cai até o env do Discloud ser atualizado (dono) |
| Certificado mTLS do Importer | `/etc/stunnel` (CA + CN) | emitir novo cert; trocar CA para revogar o antigo; restart do stunnel **só** com o fix B-069 no Importer | conexões PG do Importer reiniciam |
| Token do túnel Cloudflare | `/etc/cloudflared/token` (640 root:cloudflared) | girar o token do túnel no Cloudflare; gravar; `systemctl restart cloudflared` | ~segundos fora do ar |
| `NOX_STORAGE_BRIDGE_TOKEN` | `/etc/nox/legado.conf` + env do release | gerar novo valor; atualizar os dois; restart | timers de e-mail/autodrop falham até atualizar |
| `COOKIE_SECRET` do nox-api | `/etc/nox/api.conf` | `openssl rand -base64 32`; restart | invalida sessões do nox-api |
| Chave Brevo | `/etc/nox/legado.conf` + env do release | painel Brevo (dono) | e-mail parado até atualizar |
| Tokens de bots Telegram | `legado.conf`, `bots.conf`, env do Importer | BotFather `/revoke` (dono) | upload/leitura de mídia do bot afetado |
| Chaves SSH | `~debian/.ssh/authorized_keys` | remover a linha da chave | perda de acesso de quem a usava |

Testes isolados de revogação: `tests/session-security-hardening.test.ts`, `tests/internal-storage.test.ts` (token interno), `services/nox-api/tests/`.
