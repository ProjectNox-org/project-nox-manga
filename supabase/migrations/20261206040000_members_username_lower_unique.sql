-- Garante unicidade case-insensitive global do identificador exclusivo (@handle)
-- na tabela public.members no PG18, impedindo colisao entre maiusculas e minusculas.

CREATE UNIQUE INDEX IF NOT EXISTS members_username_lower_unique
  ON public.members (lower(username))
  WHERE username IS NOT NULL;
