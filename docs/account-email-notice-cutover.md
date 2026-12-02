# Aviso de troca de e-mail: outbox ligada ao fluxo real

Status: **ligada no código e provada em PostgreSQL isolado.** A linha é gravada
por `applyEmailChange` na mesma transação da troca e das revogações de sessão;
o endpoint interno `email-processor` (o mesmo que o cron do Worker chama) drena a
fila. O aviso direto foi **removido** de `confirm-email`, então existe um único
caminho de entrega e não há duplicação entre aviso direto e fila.

## O que mudou

| Peça | Estado |
|---|---|
| `supabase/migrations/20261130120000_account_email_outbox.sql` | criada; aplicada **só no banco isolado** de teste |
| `yugabyte/migrations/20261130120000_account_email_outbox.sql` | criada; **não aplicada** em YSQL real |
| `src/lib/server/account-email-outbox.ts` | integrado: usado por `account-security.ts` e pelo endpoint |
| `src/lib/server/account-security.ts` | `applyEmailChange` enfileira na **mesma transação** (fail-closed) |
| `src/routes/auth/confirm-email/+server.ts` | aviso direto **removido**; só `applyEmailChange` |
| `src/routes/api/internal/email-processor/+server.ts` | `runAccountOutboxIsolated` no `Promise.all` (GET e POST) |
| `notifications.ts`, fila scan, Importer | **intocados** |

`runAccountOutboxIsolated` nunca rejeita, então a rodada de scan mantém o mesmo
comportamento (uma falha do scan continua rejeitando; uma falha da outbox de
conta vira `lastError` na resposta, sem afetar o scan).

## Pendente de operação (não feito aqui)

1. **Aplicar a migration no YSQL real** (`yugabyte/migrations/...`) — sem isso,
   `applyEmailChange` falha fechada e a troca de e-mail é recusada.
2. **Provar grants e o cron** em produção: `has_table_privilege` na conexão de
   `withYugabyteTransaction` e uma janela `0 * * * *` com
   `[CRON_EMAIL_PROCESSOR] Status 200`.
3. Nenhuma migration foi aplicada em banco real; tudo rodou no cluster
   descartável descrito abaixo.

_Rollback do código:_ restaurar o bloco `sendBrevoEmail` em `confirm-email` e
remover a chamada de `enqueueAccountEmailNotice` de `applyEmailChange`. A tabela
pode ficar: linhas PENDING nunca são apagadas pelo purge.

## Garantias reais (não prometa mais que isto)

- A linha é durável e tem **no máximo 5 tentativas**; `attempts` só cresce no
  claim, então o teto conta tentativas reais, não falhas.
- Falha permanente → `FAILED` terminal imediato. Falha transitória → `PENDING`
  com backoff 1m/5m/15m/60m.
- Conclusão com `lease_version` antigo é descartada (`rowCount = 0`); lease
  vencido é reclamado com `FOR UPDATE SKIP LOCKED`. Dois índices parciais
  sustentam as duas pernas do claim.
- Um `PENDING` sem atraso explícito recebe 60 s (`COALESCE` no UPDATE).
- **Não** há entrega eventual: cron parado deixa linhas PENDING.
- **Não** há exactly-once: a entrega externa é **at-least-once**. Um worker que
  perde o lease depois de o Brevo aceitar pode reenviar. O header
  `X-Provider-Request-Key` é apenas metadado: a API `/v3/smtp/email` da Brevo
  **não tem chave de idempotência verificada**, então não é possível deduplicar
  no provedor. Duplicata é aceitável porque o aviso não executa ação
  irreversível.

## PII

- `recipient_email` é o endereço **antigo**, necessário para enviar; retido 7
  dias após o estado terminal.
- O endereço **novo** nunca é gravado: só a forma mascarada (`a***@dominio`)
  dentro do `html_body`, escapada.
- `html_body` ≤ 2048 caracteres, `last_error` ≤ 300 chars e só a classe do erro.
- `PENDING`/`PROCESSING` **nunca** são purgados.

## Testes executados (PostgreSQL isolado)

Cluster descartável em `laboratorios/.../.pg-isolated`, sem conexão com
produção. Ver o relatório da sessão para comandos e saída. Cobertura:

- `tests/account-email-outbox-pipeline.db.test.ts`: idempotência, rollback da
  transação, claim/send/complete, fencing, retry com backoff, falha permanente,
  teto de 5 tentativas, **reclaim de lease vencido** (crash/recuperação),
  terminalização por teto, corrida SKIP LOCKED, purge e **isolamento da fila
  scan** (`scan_email_outbox_ysql` intacta).
- `tests/email-change-atomicity.db.test.ts`: o aviso é enfileirado na transação
  real de `applyEmailChange`, replay não duplica e uma falha do INSERT reverte
  a troca de e-mail e as revogações.
- `tests/account-email-processor-endpoint.test.ts`: o endpoint real roda as duas
  rodadas de scan com os mesmos argumentos, chama a outbox de conta uma vez e
  reporta as estatísticas separadamente.

## Limitações registradas

- O pipeline foi provado em **PostgreSQL 18**, não em YSQL real. Diferenças de
  `SKIP LOCKED`/`FOR UPDATE` entre os dois motores não foram exercitadas.
- O disparo do cron pela plataforma não é exercitado por teste; só `wrangler
  tail` mais `sent_at` recente provam isso.
- A fila scan do teste de isolamento é um stand-in mínimo (`scan_email_outbox_ysql`
  com `status`/`attempts`), suficiente para detectar qualquer escrita cruzada,
  não a fidelidade do schema real.
