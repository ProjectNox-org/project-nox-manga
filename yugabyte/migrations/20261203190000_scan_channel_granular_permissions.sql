-- ============================================================================
-- PROJECT NOX - Migration: Permissões granulares por Categoria e Canal no Chat
-- + Herança padrão da categoria + Exceções por canal/usuário/escrita
-- ============================================================================

-- 1. Permissões diretamente nas Categorias de Chat
ALTER TABLE public.scan_chat_categories
  ADD COLUMN IF NOT EXISTS is_private boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS allowed_roles text[] NOT NULL DEFAULT '{OWNER,ADMIN,MANAGER,UPLOADER,MEMBER}'::text[],
  ADD COLUMN IF NOT EXISTS allowed_position_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS allowed_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS denied_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS write_mode text NOT NULL DEFAULT 'ALL',
  ADD COLUMN IF NOT EXISTS write_roles text[] NOT NULL DEFAULT '{OWNER,ADMIN,MANAGER,UPLOADER,MEMBER}'::text[],
  ADD COLUMN IF NOT EXISTS write_position_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS write_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS denied_write_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scan_chat_categories_write_mode_chk'
  ) THEN
    ALTER TABLE public.scan_chat_categories
      ADD CONSTRAINT scan_chat_categories_write_mode_chk
      CHECK (write_mode IN ('ALL', 'READ_ONLY', 'CUSTOM'));
  END IF;
END $$;

-- 2. Herança e permissões individuais nos Canais
ALTER TABLE public.scan_channels
  ADD COLUMN IF NOT EXISTS inherit_category_permissions boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS allowed_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS denied_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS write_mode text NOT NULL DEFAULT 'ALL',
  ADD COLUMN IF NOT EXISTS write_roles text[] NOT NULL DEFAULT '{OWNER,ADMIN,MANAGER,UPLOADER,MEMBER}'::text[],
  ADD COLUMN IF NOT EXISTS write_position_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS write_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS denied_write_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scan_channels_write_mode_chk'
  ) THEN
    ALTER TABLE public.scan_channels
      ADD CONSTRAINT scan_channels_write_mode_chk
      CHECK (write_mode IN ('ALL', 'READ_ONLY', 'CUSTOM'));
  END IF;
END $$;

-- 3. Backfill seguro para canais existentes de anúncios / privados (sem quebrar regras atuais)
UPDATE public.scan_channels
SET write_mode = 'READ_ONLY',
    write_roles = ARRAY['OWNER', 'ADMIN', 'MANAGER']::text[],
    inherit_category_permissions = false
WHERE upper(COALESCE(type, 'CHAT')) IN ('ANNOUNCEMENT', 'ANNOUNCEMENTS')
  AND write_mode = 'ALL';

UPDATE public.scan_channels
SET inherit_category_permissions = false
WHERE is_private = true
  AND inherit_category_permissions = true;

-- 4. Garantir categorias persistidas e vinculadas para canais legados sem category_id (ex: Produção)
INSERT INTO public.scan_chat_categories (scan_id, name, display_order)
SELECT DISTINCT
  ch.scan_id,
  btrim(ch.category) AS name,
  CASE
    WHEN upper(btrim(ch.category)) = 'GERAL' THEN 10
    WHEN upper(btrim(ch.category)) IN ('PRODUÇÃO', 'PRODUCAO') THEN 20
    ELSE 50
  END AS display_order
FROM public.scan_channels ch
WHERE ch.category_id IS NULL
  AND btrim(COALESCE(ch.category, '')) <> ''
  AND lower(btrim(ch.category)) <> 'sem categoria'
ON CONFLICT (scan_id, lower(btrim(name))) DO NOTHING;

UPDATE public.scan_channels ch
SET category_id = cat.id,
    category = cat.name
FROM public.scan_chat_categories cat
WHERE ch.scan_id = cat.scan_id
  AND ch.category_id IS NULL
  AND btrim(COALESCE(ch.category, '')) <> ''
  AND lower(btrim(ch.category)) <> 'sem categoria'
  AND lower(btrim(cat.name)) = lower(btrim(ch.category));
