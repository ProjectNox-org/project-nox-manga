-- Unify redundant global role EDITOR into canonical STAFF_SITE
-- Preserves Scan-internal roles/positions (scan_members, scan_positions, scan_invites)
-- and PR #315 integrity (access_roles_user_id_fkey + trg_members_ensure_access_role).

-- 1. Migrate any legacy global EDITOR assignments to STAFF_SITE
UPDATE public.access_roles
SET role = 'STAFF_SITE'
WHERE role = 'EDITOR';

-- 2. Restrict access_roles to the 4 canonical global site roles
ALTER TABLE public.access_roles DROP CONSTRAINT IF EXISTS access_roles_role_check;
ALTER TABLE public.access_roles ADD CONSTRAINT access_roles_role_check
  CHECK (role IN ('USER', 'STAFF_SITE', 'MODERATOR', 'ADMIN'));

-- 3. Update helper/legacy DB functions when present (safe for both Supabase CI replay and VPS PG18)
DO $do$
BEGIN
  IF to_regprocedure('public.is_editor()') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.is_editor()
      RETURNS boolean
      LANGUAGE sql
      STABLE
      AS $inner$
        SELECT coalesce(public.current_role() IN ('ADMIN', 'MODERATOR', 'STAFF_SITE'), false)
      $inner$;
    $fn$;
  END IF;

  IF to_regprocedure('public.claim_editor_invite()') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.claim_editor_invite()
      RETURNS boolean
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = ''
      AS $inner$
      DECLARE e text;
      BEGIN
        SELECT lower(email) INTO e FROM auth.users WHERE id = auth.uid() AND email_confirmed_at IS NOT NULL;
        IF e IS NULL THEN RETURN false; END IF;
        PERFORM 1 FROM public.editor_invites WHERE email = e FOR UPDATE;
        IF NOT FOUND THEN RETURN false; END IF;
        UPDATE public.access_roles SET role = 'STAFF_SITE' WHERE user_id = auth.uid() AND role = 'USER' AND NOT suspended;
        IF NOT FOUND THEN RETURN false; END IF;
        DELETE FROM public.editor_invites WHERE email = e;
        INSERT INTO public.notifications(user_id, kind, body, href, dedupe_key)
        VALUES(auth.uid(), 'editorial', 'Acesso Staff do Site concedido. Bem-vindo à equipe!', '/admin', 'role:staff_site')
        ON CONFLICT DO NOTHING;
        INSERT INTO public.audit_log(actor_id, action, target_id) VALUES(auth.uid(), 'editor_invite_claimed', auth.uid());
        RETURN true;
      END
      $inner$;
    $fn$;
  END IF;

  IF to_regprocedure('public.owner_action(text, jsonb)') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.owner_action(p_action text, p_data jsonb)
      RETURNS jsonb
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = ''
      AS $inner$
      DECLARE v_id uuid;
      BEGIN
        PERFORM pg_advisory_xact_lock(743829102);
        IF NOT public.is_owner() THEN RAISE EXCEPTION 'Somente administradores' USING errcode = '42501'; END IF;
        v_id := nullif(p_data->>'id', '')::uuid;
        IF p_action = 'role' THEN
          UPDATE public.access_roles SET role = p_data->>'role' WHERE user_id = v_id;
          IF p_data->>'role' = 'STAFF_SITE' THEN
            INSERT INTO public.notifications(user_id, kind, body, href, dedupe_key)
            VALUES(v_id, 'editorial', 'Acesso Staff do Site concedido pelo administrador. Bem-vindo à equipe!', '/admin', 'role:staff_site')
            ON CONFLICT DO NOTHING;
          END IF;
        ELSIF p_action = 'suspend' THEN UPDATE public.access_roles SET suspended = (p_data->>'suspended')::boolean WHERE user_id = v_id;
        ELSIF p_action = 'toggle_test_account' THEN UPDATE public.members SET is_test = (p_data->>'is_test')::boolean WHERE id = v_id;
        ELSIF p_action = 'moderate' THEN UPDATE public.comments SET removed = (p_data->>'removed')::boolean WHERE id = v_id;
        ELSIF p_action = 'setting' THEN UPDATE public.settings SET value = p_data->>'value' WHERE key = p_data->>'key';
        ELSIF p_action = 'delete_chapter' THEN DELETE FROM public.chapters WHERE id = v_id;
        ELSIF p_action = 'delete_work' THEN DELETE FROM public.works WHERE id = v_id;
        ELSE RAISE EXCEPTION 'Ação administrativa inválida'; END IF;
        IF NOT EXISTS(SELECT 1 FROM public.access_roles WHERE role = 'ADMIN' AND NOT suspended) THEN
          RAISE EXCEPTION 'Mantenha pelo menos um administrador ativo';
        END IF;
        INSERT INTO public.audit_log(actor_id, action, target_id) VALUES(auth.uid(), p_action, v_id);
        RETURN jsonb_build_object('ok', true);
      END
      $inner$;
    $fn$;
  END IF;
END
$do$;

-- 4. Update public.reserve_media to accept only canonical global staff roles (ADMIN, MODERATOR, STAFF_SITE)
CREATE OR REPLACE FUNCTION public.reserve_media(
  p_id uuid,
  p_user uuid,
  p_provider text,
  p_mime text,
  p_width integer,
  p_height integer,
  p_bytes integer,
  p_sha256 text,
  p_purpose text DEFAULT 'editorial'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(547291046);

  IF NOT EXISTS (
    SELECT 1 FROM public.access_roles a
    JOIN auth.users u ON u.id = a.user_id
    WHERE a.user_id = p_user
      AND NOT a.suspended
      AND u.email_confirmed_at IS NOT NULL
      AND (
        a.role IN ('ADMIN', 'MODERATOR', 'STAFF_SITE')
        OR p_purpose IN ('avatar', 'banner', 'profile_banner', 'comment_banner', 'comment_media', 'comment_attachment')
        OR (
          p_purpose IN ('scan_logo', 'scan_banner')
          AND EXISTS (
            SELECT 1 FROM public.scan_members sm
            WHERE sm.user_id = p_user
              AND sm.role IN ('OWNER', 'ADMIN', 'MANAGER', 'UPLOADER')
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'Upload não autorizado' USING errcode = '42501';
  END IF;

  IF p_purpose IN ('avatar', 'banner', 'profile_banner', 'comment_banner', 'comment_media', 'comment_attachment') THEN
    IF (
      SELECT count(*) FROM public.media
      WHERE created_by = p_user
        AND storage_ready = false
        AND created_at > now() - interval '15 seconds'
    ) >= 5 THEN
      RAISE EXCEPTION 'Upload em andamento. Aguarde alguns instantes antes de enviar novamente.';
    END IF;
  END IF;

  DELETE FROM public.media
  WHERE created_by = p_user
    AND storage_ready = false
    AND created_at < now() - interval '5 minutes';

  -- Free storage cap ONLY for supabase provider (not applied to telegram)
  IF p_provider = 'supabase' AND (
    SELECT coalesce(sum(bytes), 0) FROM public.media WHERE provider = 'supabase'
  ) + p_bytes > 750000000 THEN
    RAISE EXCEPTION 'A reserva de armazenamento gratuito foi atingida';
  END IF;

  INSERT INTO public.media(
    id, provider, provider_key, mime, width, height, bytes, sha256, created_by, storage_ready, purpose
  ) VALUES (
    p_id, p_provider, p_id::text, p_mime, p_width, p_height, p_bytes, p_sha256, p_user, false, p_purpose
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_media(uuid,uuid,text,text,integer,integer,integer,text,text) FROM public,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_media(uuid,uuid,text,text,integer,integer,integer,text,text) TO service_role;

-- 5. Update media RLS policies when present (Supabase / pg_policies parity)
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'media' AND policyname = 'storage_supremo_media_select') THEN
    DROP POLICY IF EXISTS storage_supremo_media_select ON public.media;
    CREATE POLICY storage_supremo_media_select ON public.media
      FOR SELECT TO anon, authenticated
      USING (
        access_class = 'PUBLIC'
        OR created_by = auth.uid()
        OR (access_class = 'STAFF_ONLY' AND EXISTS (
          SELECT 1 FROM public.access_roles WHERE user_id = auth.uid() AND role IN ('STAFF_SITE', 'MODERATOR', 'ADMIN')
        ))
        OR (access_class = 'ADMIN_ONLY' AND EXISTS (
          SELECT 1 FROM public.access_roles WHERE user_id = auth.uid() AND role = 'ADMIN'
        ))
      );
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'media' AND policyname = 'storage_supremo_media_update') THEN
    DROP POLICY IF EXISTS storage_supremo_media_update ON public.media;
    CREATE POLICY storage_supremo_media_update ON public.media
      FOR UPDATE TO authenticated
      USING (
        created_by = auth.uid()
        OR EXISTS (
          SELECT 1 FROM public.access_roles WHERE user_id = auth.uid() AND role IN ('STAFF_SITE', 'MODERATOR', 'ADMIN')
        )
      );
  END IF;
END
$do$;
