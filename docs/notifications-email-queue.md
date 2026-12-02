# Fila de e-mail de capítulos (relay)

Escopo: apenas notificações `NEW_CHAPTER` e `BULK_CHAPTERS`. Os demais tipos
continuam usando `scan_email_outbox` sem alteração.

## Fluxo

1. `chapters.published_at` dispara o fan-out existente.
2. `trg_notifications_email_state` (`BEFORE INSERT`) marca `email_state='PENDING'`.
3. O trigger legado ignora os dois tipos escopados.
4. `claim_scan_email_outbox_ysql()` chama
   `enqueue_pending_chapter_emails_ysql()`, que resolve cada linha devida e
   grava em `scan_email_outbox_ysql` com `idempotency_key = 'email:' || id`.
   Se a chave já existe, a linha existente decide: `PENDING`/`PROCESSING`/`SENT`
   mantêm a notificação `QUEUED`; qualquer outro estado (ex.: `FAILED`,
   `SUPPRESSED`) a marca `FAILED` com `OUTBOX_<estado>` — nunca um `QUEUED`
   falso. Nenhuma linha da fila é apagada.
5. Falha transitória (`08/40/53/57/58`) incrementa tentativas e agenda backoff
   (120/240/480/960 s). A quinta falha vira `FAILED` com
   `MAX_ATTEMPTS:<SQLSTATE>`. Falha permanente vira `FAILED` na primeira com
   `PERMANENT:<SQLSTATE>`. Nenhuma linha é apagada.

## Saúde e operação

```sql
-- Contagens sem PII (SECURITY DEFINER por causa da RLS por usuário)
SELECT * FROM public.count_chapter_email_states_ysql();

-- Saúde do relay: ok, último SQLSTATE (5 caracteres) e since
SELECT * FROM public.chapter_email_relay_health();
```

O endpoint interno `/api/internal/email-processor` drena antes de contar e
degrada para 503 quando há `FAILED`, erro de contagem, backlog `PENDING` com
mais de 7200 s (dois ciclos do cron horário) ou relay não saudável. A resposta
expõe somente contagens e o SQLSTATE; nunca endereço, corpo ou payload.

## Resolução manual (auditável, sem reenvio automático)

```sql
SELECT public.requeue_chapter_email(
  '<notification_id>'::uuid,
  'motivo operacional (<= 120 caracteres)'
);
```

Só atua em `NEW_CHAPTER`/`BULK_CHAPTERS` e somente a partir de
`FAILED`/`NO_ADDRESS`. A linha volta a `PENDING` com `email_attempts = 0` e o
rastro fica em `email_last_error` (`MANUAL:<motivo>|prev:<erro anterior>`).
Não existe reparo em massa nem TTL do rastro. Um `FAILED` com prefixo
`OUTBOX_` indica que a chave `email:<id>` já pertence a uma linha terminal da
fila: o requeue sozinho não a substitui — o operador precisa inspecionar/resolver
a linha existente antes, pois nada é apagado automaticamente.

## Limites

- Entrega at-least-once; não há exactly-once Brevo.
- `NONE` histórico nunca é enfileirado; não há replay de histórico.
- A cópia Supabase da migration cria `public.scan_email_outbox_ysql` (mesma
  forma do track YSQL) **apenas quando a tabela está ausente**; o lockdown de
  RLS/grants é aplicado **sempre**, inclusive quando outro track já criou a
  tabela. Um deploy só-PostgreSQL resolve o tipo de `claim_scan_email_outbox_ysql`
  e uma fila pré-existente não fica aberta a papéis de API. O rollback não
  remove a tabela.
- `claim_scan_email_outbox_ysql` teve o `EXECUTE` default de `PUBLIC` revogado
  (`CREATE OR REPLACE` preserva ACLs antigas); `nox_app` recebe grant explícito
  quando existe e o owner mantém `EXECUTE`. O papel real de deploy/worker ainda
  precisa de preflight read-only: se não for o owner nem `nox_app`, o grant da
  fila e da função deve ser confirmado antes do deploy.
- `guard_notification_email_state` usa uma **allow-list explícita por
  identidade exata** (`current_user`): só o dono da tabela `notifications` e o
  papel dedicado `notification_email_relay` mudam o estado interno. Não usa
  membership, `session_user` nem GUC de sessão — um `SECURITY DEFINER`
  arbitrário, mesmo com owner privilegiado ou membros, é negado. Se a tabela for
  re-atribuída a um papel de app (`nox_app`/`anon`/`authenticated`/`service_role`),
  a guarda **fecha** mesmo para o owner.
- O relay e o requeue são `SECURITY DEFINER` de owner `notification_email_relay`
  (NOLOGIN/NOINHERIT) e recebem apenas o mínimo: `SELECT/UPDATE` em
  `notifications` e na tabela de saúde, `SELECT/INSERT` na fila, `SELECT` de
  colunas em `auth.users`/`members` e `EXECUTE` no payload/`fn_html_escape`;
  políticas RLS dedicadas liberam só as linhas que eles operam. O app não
  consegue `SET ROLE notification_email_relay`.
- **Fail-closed para papel preexistente:** a migration nunca altera o papel que
  encontrou nem cria/remove memberships. Ela aborta (códigos
  `RELAY_OWNER_ROLE_UNSAFE`, `..._HAS_MEMBERS`, `..._HAS_MEMBERSHIPS`,
  `APP_ROLE_CAN_ASSUME_TRUSTED_ROLE`, `NOTIFICATION_TABLE_OWNED_BY_APP_ROLE`) se
  o papel tiver LOGIN/SUPERUSER/BYPASSRLS/CREATEROLE/CREATEDB/REPLICATION, se
  alguém puder assumi-lo (`SET ROLE`), se ele herdar outro papel, se um papel de
  app for owner da tabela ou membro do owner/relay. Grants extras que o papel já
  possuía em outros objetos **não são auditados nem revogados** (limite
  explícito).
- Pré-condições de deploy: executar como superuser (necessário para
  `CREATE ROLE` e `ALTER FUNCTION ... OWNER` sem adicionar memberships), com
  permissão para os grants em `auth.users`/`members`; do contrário a migration
  **abre falha alta** (`RELAY_OWNER_ROLE_REQUIRED`,
  `RELAY_OWNER_ALTER_REQUIRES_SUPERUSER`) em vez de rebaixar a proteção.
- Rollback **não é destrutivo e não é automático**: restaura os dois corpos de
  função a partir do backup, derruba só os objetos criados por esta migration e
  **não** altera nem remove um `notification_email_relay` preexistente, seus
  memberships ou grants. A remoção do papel/grants é manual, após revisão.
- YSQL não foi validado; a migration foi aplicada e testada apenas em PostgreSQL 18.
- A migration foi criada só no track `supabase/migrations`. O track ativo de
  produção (G2) e o papel de deploy (`<app_role>`) ainda precisam de confirmação
  read-only antes do deploy.
