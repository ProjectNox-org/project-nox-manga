# Unicidade case-insensitive de e-mail (`auth.users.email`)

Migration: `20261129234500_auth_users_email_lower_unique.sql`, presente em
`supabase/migrations/` e `yugabyte/migrations/` (paridade).

Cria `auth_users_email_lower_uidx`, índice único em `lower(email)`. É a garantia de
concorrência usada por:

- `src/lib/server/account-security.ts` — troca de e-mail (`EMAIL_CHANGE_UPDATE_SQL`);
- `src/lib/server/yugabyte-auth.ts` — cadastro (o pré-check `LOWER(email) = LOWER($1)`
  é só UX; o índice é quem decide).

## O que a migration faz e não faz

- Faz: aborta se já existirem e-mails duplicados case-insensitive, informando **apenas
  a quantidade** de grupos e de registros em conflito. Endereços nunca aparecem em
  exceção mensagem ou log (minimização de PII); a lista fica para consulta manual.
- Faz: verifica o índice `auth_users_email_lower_uidx` antes e depois do `CREATE`
  (tabela correta, unique, válido/ready, não parcial, chave única, expressão exatamente
  `lower(email)`, `NULLS DISTINCT`). Índice com mesmo nome mas definição diferente,
  inválido, não-unique ou parcial **aborta a migration**; nunca é substituído,
  reconstruído ou adotado silenciosamente.
- Faz: mantém `NULL` múltiplo permitido (semântica padrão de índice único).
- Não faz: nenhum `INSERT`/`UPDATE`/`DELETE`, nenhuma normalização de dados
  existentes. E-mails antigos mantêm a caixa original.
- `''` (string vazia) conta como valor: dois cadastros com e-mail vazio colidem.

## Pré-requisitos (não presumir deploy)

1. A migration precisa ser aplicada por um role **dono de `auth.users`**
   (Supabase: `postgres`/`supabase_admin`; a tabela pertence a `supabase_auth_admin`).
   Role de aplicação comum falha no `CREATE INDEX`.
2. Postgres >= 12 (índice de expressão). Validado em PostgreSQL 18.7.
3. Se houver duplicatas, a migration falha informando só as contagens. Resolva **à mão**
   (decisão de produto: qual conta fica com o endereço) e rode de novo. A migration
   nunca escolhe por você e nunca imprime endereços.
4. Se já existir um índice chamado `auth_users_email_lower_uidx`, ele precisa passar na
   verificação (unique, válido, `lower(email)`, `NULLS DISTINCT`). Caso contrário a
   migration aborta dizendo o motivo exato; corrija de propósito (`REINDEX`/`DROP` +
   rebuild) e rode de novo. Ela não conserta nem apaga o índice por conta própria.
5. Custo de lock: o build simples bloqueia escritas em `auth.users` durante o scan.
   Em tabela grande, construa antes fora de transação:
   `CREATE UNIQUE INDEX CONCURRENTLY auth_users_email_lower_uidx ON auth.users (lower(email));`
   — a migration depois é no-op e a verificação aceita o índice se ele estiver válido.
6. YSQL: exige build que suporte índice de expressão **e** as funções de catálogo
   usadas na verificação (`pg_index`, `pg_get_expr`). Se o alvo recusar qualquer uma,
   a migration aborta sem aplicar nada ("não foi possível verificar" nunca vira
   sucesso). O fallback documentado no cabeçalho do arquivo (coluna gerada
   `email_lower`) só deve ser usado após confirmar suporte no alvo real, e a
   verificação precisa ser adaptada junto — não enfraquecida.

## Verificação

```bash
npm run test:email-uniqueness   # PostgreSQL real efêmero (initdb/pg_ctl) ou TEST_DATABASE_URL local
npm run db:test                 # sanidade de todas as migrations em PGlite
```

`scripts/test-email-uniqueness-postgres.mjs` cria um cluster isolado em
`/tmp/opencode`, valida duplicata pré-existente (contagens, sem endereço na exceção),
índice de mesmo nome não-unique / coluna errada / inválido / `NULLS NOT DISTINCT`
(todos recusados e preservados), caixa mista em insert e update, `NULL`,
concorrência (3 rodadas, 1 vencedor por endereço), reaplicação idempotente e a
paridade da cópia YSQL. Não toca em QA nem em produção; o cluster e o banco de
teste são descartados no final.
