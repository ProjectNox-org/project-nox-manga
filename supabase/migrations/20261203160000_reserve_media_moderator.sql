-- B-070: the Moderador (MODERATOR) edits works like the rest of the site leadership (OBS-007) but reserve_media
-- refused its uploads ('Upload não autorizado'): no cover or page upload from the panel. Body copied from production
-- (pg_get_functiondef, 2026-12-03); only the role list changes. Idempotent (CREATE OR REPLACE), no data touched.
CREATE OR REPLACE FUNCTION public.reserve_media(p_id uuid, p_user uuid, p_provider text, p_mime text, p_width integer, p_height integer, p_bytes integer, p_sha256 text, p_purpose text DEFAULT 'editorial'::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
BEGIN
  -- Authorization check: allow ADMIN, STAFF_SITE, legacy EDITOR, or specialized media purposes
  IF NOT EXISTS (
    SELECT 1 FROM public.access_roles a
    JOIN auth.users u ON u.id = a.user_id
    WHERE a.user_id = p_user
      AND NOT a.suspended
      AND u.email_confirmed_at IS NOT NULL
      AND (
        a.role IN ('ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR')
        OR p_purpose IN ('avatar', 'banner', 'profile_banner', 'comment_banner', 'comment_media', 'comment_attachment')
        OR (
          p_purpose IN ('scan_logo', 'scan_banner', 'scan_chapter')
          AND EXISTS (
            SELECT 1 FROM public.scan_members sm
            WHERE sm.user_id = p_user
              AND COALESCE(sm.hidden_by_admin, false) = false
              AND sm.role IN ('OWNER', 'ADMIN', 'UPLOADER')
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'Upload não autorizado' USING errcode = '42501';
  END IF;

  -- IN-FLIGHT CONCURRENCY LOCK (throttles concurrent spam within a 15-second window)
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

  -- Clean up stale unready reservations older than 5 minutes for this user
  DELETE FROM public.media
  WHERE created_by = p_user
    AND storage_ready = false
    AND created_at < now() - interval '5 minutes';

  INSERT INTO public.media(
    id, provider, provider_key, mime, width, height, bytes, sha256, created_by, storage_ready, purpose
  ) VALUES (
    p_id, p_provider, p_id::text, p_mime, p_width, p_height, p_bytes, p_sha256, p_user, false, p_purpose
  );
END;
$function$

;
