-- Migration: Reader notification preferences, pending email changes,
-- modernized chapter e-mail payload (official logo + projectnox.org + text_body),
-- and safe chapter publication notification trigger.
--
-- Additive and idempotent. Safe to run on PG18 alongside Importer V3.

-- 1. Reader notification preferences ----------------------------------------

CREATE TABLE IF NOT EXISTS public.member_notification_preferences (
  user_id uuid PRIMARY KEY REFERENCES public.members(id) ON DELETE CASCADE,
  email_new_chapters boolean NOT NULL DEFAULT true,
  email_mentions boolean NOT NULL DEFAULT true,
  email_replies boolean NOT NULL DEFAULT true,
  email_activity boolean NOT NULL DEFAULT true,
  inapp_new_chapters boolean NOT NULL DEFAULT true,
  inapp_mentions boolean NOT NULL DEFAULT true,
  inapp_replies boolean NOT NULL DEFAULT true,
  inapp_activity boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.member_notification_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.member_notification_preferences FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.member_notification_preferences FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.member_notification_preferences FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.member_notification_preferences FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.member_notification_preferences TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.member_notification_preferences';
    EXECUTE 'CREATE POLICY nox_app_all ON public.member_notification_preferences FOR ALL TO nox_app USING (true) WITH CHECK (true)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notification_email_relay') THEN
    EXECUTE 'GRANT SELECT ON TABLE public.member_notification_preferences TO notification_email_relay';
    EXECUTE 'DROP POLICY IF EXISTS notification_email_relay_read ON public.member_notification_preferences';
    EXECUTE 'CREATE POLICY notification_email_relay_read ON public.member_notification_preferences FOR SELECT TO notification_email_relay USING (true)';
  END IF;
END $do$;

-- 2. Pending e-mail changes (UX state for resend/cancel without mutating auth.users.email)

CREATE TABLE IF NOT EXISTS public.member_pending_email_changes (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  new_email text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

ALTER TABLE public.member_pending_email_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.member_pending_email_changes FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.member_pending_email_changes FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.member_pending_email_changes FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.member_pending_email_changes FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.member_pending_email_changes TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.member_pending_email_changes';
    EXECUTE 'CREATE POLICY nox_app_all ON public.member_pending_email_changes FOR ALL TO nox_app USING (true) WITH CHECK (true)';
  END IF;
END $do$;

-- 3. Plain-text body column on scan_email_outbox_ysql ------------------------

ALTER TABLE public.scan_email_outbox_ysql
  ADD COLUMN IF NOT EXISTS text_body text;

-- 3b. Ensure fn_html_escape exists on PG18 hosts where 20260912030000 was not run

CREATE OR REPLACE FUNCTION public.fn_html_escape(p_str text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT replace(replace(replace(replace(replace(COALESCE(p_str, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;'), '''', '&#039;');
$$;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notification_email_relay') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.fn_html_escape(text) TO notification_email_relay';
  END IF;
END $do$;

-- 4. Modernize notification_email_payload (official logo + projectnox.org + text)

CREATE OR REPLACE FUNCTION public.notification_email_payload(p public.notifications)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_email text;
  v_username text;
  v_subject text;
  v_html text;
  v_text text;
  v_badge_color text := '#b59af5';
  v_badge_bg text := 'rgba(181, 154, 245, 0.14)';
  v_badge_border text := 'rgba(181, 154, 245, 0.4)';
  v_badge_text text := 'NOTIFICAÇÃO';
  v_cta_label text := 'Acessar no Project Nox';
  v_url text;
  v_priority text := 'NORMAL';
  v_base_url text := 'https://projectnox.org';
  v_prefs_url text := 'https://projectnox.org/me?tab=notifications#preferencias';
  v_logo_url text := 'https://projectnox.org/brand/nox-logo-email.png';
BEGIN
  SELECT email INTO v_email
    FROM auth.users
   WHERE id = p.user_id;

  IF v_email IS NULL OR length(trim(v_email)) = 0 THEN
    RETURN NULL::jsonb;
  END IF;

  SELECT COALESCE(display_name, username, 'Membro') INTO v_username
    FROM public.members
   WHERE id = p.user_id;

  v_username := COALESCE(v_username, 'Membro');
  v_subject := '[Project Nox] ' || COALESCE(NULLIF(p.title, ''), 'Nova notificação');

  IF p.type IN ('BULK_CHAPTERS', 'TEST') THEN
    v_priority := 'LOW';
  ELSIF p.type IN ('TASK_ASSIGNED', 'STAGE_READY', 'QC_ISSUE', 'REWORK', 'MENTION', 'ROLE_MENTION', 'TICKET_SCAN_APPLICATION', 'TICKET_MODERATION') THEN
    v_priority := 'HIGH';
  ELSE
    v_priority := COALESCE(p.priority, 'NORMAL');
    IF v_priority NOT IN ('HIGH', 'NORMAL', 'LOW') THEN
      v_priority := 'NORMAL';
    END IF;
  END IF;

  IF p.type IN ('NEW_CHAPTER', 'CHAPTER_PUBLISHED', 'BULK_CHAPTERS') THEN
    v_badge_color := '#10b981';
    v_badge_bg := 'rgba(16, 185, 129, 0.14)';
    v_badge_border := 'rgba(16, 185, 129, 0.4)';
    v_badge_text := CASE WHEN p.type = 'BULK_CHAPTERS' THEN 'NOVOS CAPÍTULOS' ELSE 'NOVO CAPÍTULO' END;
    v_subject := CASE WHEN p.type = 'BULK_CHAPTERS' THEN 'Novos capítulos disponíveis: ' ELSE 'Novo capítulo disponível: ' END || COALESCE(NULLIF(p.title, ''), 'Novo capítulo');
    v_cta_label := 'Ler Capítulo Agora';
  END IF;

  v_url := v_base_url || COALESCE(NULLIF(p.href, ''), '/notificacoes');

  v_html := '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">'
    || '<meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light"></head>'
    || '<body style="margin:0;padding:0;background-color:#07080d;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#f8fafc;-webkit-font-smoothing:antialiased;">'
    || '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#07080d" style="background-color:#07080d;min-height:100vh;padding:32px 12px;"><tr><td align="center" style="padding:0;">'
    || '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#111422" style="max-width:580px;background-color:#111422;border:1px solid #262b42;border-radius:16px;overflow:hidden;box-shadow:0 20px 48px rgba(0,0,0,0.65);">'
    || '<tr><td bgcolor="#121526" style="padding:28px 24px 22px 24px;background:linear-gradient(180deg,rgba(139,92,246,0.16) 0%,#121526 100%);border-bottom:1px solid #23283d;text-align:center;">'
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:0 auto;text-align:center;"><tr><td align="center" style="text-align:center;">'
    || '<img src="' || v_logo_url || '" alt="Project Nox" width="56" height="56" style="display:block;width:56px;height:56px;margin:0 auto 10px auto;border:0;outline:none;text-decoration:none;border-radius:12px;" />'
    || '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:12px;font-weight:800;letter-spacing:0.28em;color:#dfc28d;text-transform:uppercase;line-height:1.1;margin:0 auto;padding-left:0.28em;text-align:center;">PROJECT</div>'
    || '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:24px;font-weight:900;letter-spacing:0.22em;color:#b59af5;text-transform:uppercase;line-height:1.1;margin:4px auto 0 auto;padding-left:0.22em;text-align:center;">NOX</div>'
    || '</td></tr></table>'
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:14px auto 0 auto;text-align:center;"><tr>'
    || '<td align="center" style="background-color:' || v_badge_bg || ';border:1px solid ' || v_badge_border || ';border-radius:9999px;padding:6px 16px;text-align:center;">'
    || '<span style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:11px;font-weight:800;color:' || v_badge_color || ';text-transform:uppercase;letter-spacing:0.08em;display:inline-block;line-height:1.2;">' || v_badge_text || '</span>'
    || '</td></tr></table>'
    || '</td></tr>'
    || '<tr><td style="padding:30px 28px 32px 28px;">'
    || '<p style="margin:0 0 14px 0;font-size:15px;color:#cbd5e1;line-height:1.5;">Olá, <strong style="color:#ffffff;">' || public.fn_html_escape(v_username) || '</strong>,</p>'
    || '<h1 style="margin:0 0 16px 0;font-size:21px;font-weight:800;color:#ffffff;line-height:1.35;letter-spacing:-0.01em;overflow-wrap:anywhere;word-break:break-word;">' || public.fn_html_escape(COALESCE(p.title, 'Notificação')) || '</h1>'
    || CASE WHEN p.context IS NOT NULL AND length(trim(p.context)) > 0 THEN '<div style="margin:0 0 18px 0;display:inline-block;background:#1b2038;border:1px solid rgba(181,154,245,0.35);padding:6px 12px;border-radius:6px;font-size:12px;color:#e2d9fb;font-weight:700;">' || public.fn_html_escape(p.context) || '</div>' ELSE '' END
    || '<div style="background-color:#171b2e;border:1px solid #29304a;border-left:3px solid ' || v_badge_color || ';border-radius:8px;padding:18px 20px;margin:16px 0 24px 0;color:#e2e8f0;font-size:14.5px;line-height:1.65;overflow-wrap:anywhere;word-break:break-word;">'
    || replace(public.fn_html_escape(COALESCE(p.body, 'Você possui uma nova atualização.')), E'\n', '<br>')
    || '</div>'
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:26px auto 8px auto;"><tr>'
    || '<td align="center" style="border-radius:10px;background-color:#7c3aed;">'
    || '<a href="' || public.fn_html_escape(v_url) || '" target="_blank" style="display:inline-block;padding:14px 32px;font-size:14.5px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;background:linear-gradient(135deg,#8b5cf6 0%,#6d28d9 100%);border:1px solid #9061f9;letter-spacing:0.02em;text-align:center;box-shadow:0 4px 14px rgba(124,58,237,0.35);">'
    || v_cta_label || ' →</a>'
    || '</td></tr></table>'
    || '<div style="margin:26px 0 0 0;padding-top:20px;border-top:1px solid #23283d;">'
    || '<p style="margin:0 0 8px 0;font-size:12px;color:#94a3b8;line-height:1.5;text-align:center;">Se o botão acima não abrir, copie e cole o link no seu navegador:</p>'
    || '<div style="background:#090b13;border:1px solid #23283d;border-radius:6px;padding:10px 14px;font-size:11px;color:#c4b5fd;font-family:monospace;word-break:break-all;overflow-wrap:anywhere;text-align:center;line-height:1.45;">' || public.fn_html_escape(v_url) || '</div>'
    || '</div>'
    || '</td></tr>'
    || '<tr><td bgcolor="#0b0d17" style="padding:22px 28px;background-color:#0b0d17;border-top:1px solid #23283d;font-size:12px;color:#94a3b8;text-align:center;line-height:1.6;">'
    || '<p style="margin:0 0 6px 0;">Você recebeu esta notificação conforme suas preferências no <strong>Project Nox</strong>.</p>'
    || '<p style="margin:0 0 10px 0;font-size:11.5px;"><a href="' || v_prefs_url || '" style="color:#b59af5;text-decoration:underline;">Gerenciar preferências de notificação</a></p>'
    || '<p style="margin:0 0 8px 0;">Histórias que nascem nas sombras e conquistam a noite.</p>'
    || '<p style="margin:0;font-size:11px;">Project Nox &bull; <a href="' || v_base_url || '" style="color:#b59af5;text-decoration:none;">projectnox.org</a></p>'
    || '</td></tr></table></td></tr></table></body></html>';

  v_text := v_badge_text || E' — PROJECT NOX\n\nOlá, ' || v_username || E',\n\n'
    || COALESCE(NULLIF(p.title, ''), 'Notificação') || E'\n\n'
    || CASE WHEN p.context IS NOT NULL AND length(trim(p.context)) > 0 THEN '[' || p.context || E']\n\n' ELSE '' END
    || COALESCE(p.body, 'Você possui uma nova atualização.') || E'\n\nAcessar: ' || v_url
    || E'\n\nGerenciar preferências: ' || v_prefs_url
    || E'\n\nProject Nox — projectnox.org';

  RETURN jsonb_build_object(
    'email', v_email,
    'username', v_username,
    'subject', v_subject,
    'html', v_html,
    'text', v_text,
    'priority', v_priority
  );
END;
$function$;

-- 5. Update relay function to respect preferences & pass text_body ------------

CREATE OR REPLACE FUNCTION public.enqueue_pending_chapter_emails_ysql(p_limit integer DEFAULT 50)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r public.notifications;
  v_payload jsonb;
  v_state text;
  v_transient boolean;
  v_terminal boolean;
  v_count integer := 0;
  v_outbox_status text;
  v_email_enabled boolean := true;
BEGIN
  FOR r IN
    SELECT n.*
      FROM public.notifications n
     WHERE n.email_state = 'PENDING'
       AND n.email_next_attempt_at <= now()
       AND n.type IN ('NEW_CHAPTER','BULK_CHAPTERS')
     ORDER BY n.email_next_attempt_at, n.id
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 500))
     FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      v_email_enabled := true;
      IF to_regclass('public.member_notification_preferences') IS NOT NULL THEN
        SELECT COALESCE(p.email_new_chapters, true) INTO v_email_enabled
          FROM public.member_notification_preferences p
         WHERE p.user_id = r.user_id;
        v_email_enabled := COALESCE(v_email_enabled, true);
      END IF;

      IF NOT v_email_enabled THEN
        UPDATE public.notifications
           SET email_state = 'NONE'
         WHERE id = r.id;
        CONTINUE;
      END IF;

      v_payload := public.notification_email_payload(r);

      IF v_payload IS NULL THEN
        UPDATE public.notifications
           SET email_state = 'NO_ADDRESS', email_last_error = 'NO_EMAIL'
         WHERE id = r.id;
      ELSE
        INSERT INTO public.scan_email_outbox_ysql (
          scan_id, recipient_user_id, recipient_email, subject, html_body, text_body, priority, idempotency_key
        ) VALUES (
          NULL, r.user_id, v_payload->>'email', v_payload->>'subject',
          v_payload->>'html', v_payload->>'text', v_payload->>'priority', 'email:' || r.id
        )
        ON CONFLICT (idempotency_key) DO NOTHING;

        SELECT o.status INTO v_outbox_status
          FROM public.scan_email_outbox_ysql o
         WHERE o.idempotency_key = 'email:' || r.id;

        IF v_outbox_status IN ('PENDING', 'PROCESSING', 'SENT') THEN
          UPDATE public.notifications
             SET email_state = 'QUEUED'
           WHERE id = r.id;
          v_count := v_count + 1;
        ELSE
          UPDATE public.notifications
             SET email_state = 'FAILED',
                 email_last_error = left('OUTBOX_' || COALESCE(v_outbox_status, 'MISSING'), 500)
           WHERE id = r.id;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
      v_transient := v_state LIKE '08%' OR v_state LIKE '40%' OR v_state LIKE '53%'
                  OR v_state LIKE '57%' OR v_state LIKE '58%';
      v_terminal  := NOT v_transient OR r.email_attempts + 1 >= 5;

      BEGIN
        UPDATE public.notifications
           SET email_attempts = email_attempts + 1,
               email_last_error = CASE WHEN NOT v_terminal THEN v_state
                                       WHEN v_transient THEN 'MAX_ATTEMPTS:' || v_state
                                       ELSE 'PERMANENT:' || v_state END,
               email_state = CASE WHEN v_terminal THEN 'FAILED' ELSE 'PENDING' END,
               email_next_attempt_at = CASE WHEN v_terminal THEN email_next_attempt_at
                                            ELSE now() + LEAST(3600, 60 * power(2, r.email_attempts + 1)) * interval '1 second' END
         WHERE id = r.id;
      EXCEPTION WHEN OTHERS THEN NULL;
      END;

      IF v_terminal THEN
        BEGIN
          UPDATE public.notification_email_relay_health
             SET last_sqlstate = v_state, last_failed_at = now()
           WHERE id = 1 AND last_sqlstate IS DISTINCT FROM v_state;
        EXCEPTION WHEN OTHERS THEN NULL;
        END;
      END IF;
    END;
  END LOOP;

  IF v_count > 0 THEN
    UPDATE public.notification_email_relay_health
       SET last_sqlstate = NULL, last_failed_at = NULL, last_ok_at = now()
     WHERE id = 1 AND last_sqlstate IS NOT NULL;
  END IF;

  RETURN v_count;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  BEGIN
    UPDATE public.notification_email_relay_health
       SET last_sqlstate = v_state, last_failed_at = now()
     WHERE id = 1 AND last_sqlstate IS DISTINCT FROM v_state;
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
  RETURN 0;
END;
$$;

-- 6. Safe chapter publication trigger (Importer V3 safe) ---------------------

CREATE OR REPLACE FUNCTION public.mark_notification_email_pending() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_email_enabled boolean := true;
BEGIN
  IF NEW.type IN ('NEW_CHAPTER','BULK_CHAPTERS') THEN
    IF to_regclass('public.member_notification_preferences') IS NOT NULL THEN
      SELECT COALESCE(p.email_new_chapters, true) INTO v_email_enabled
        FROM public.member_notification_preferences p
       WHERE p.user_id = NEW.user_id;
      v_email_enabled := COALESCE(v_email_enabled, true);
    END IF;
    IF v_email_enabled THEN
      NEW.email_state := 'PENDING';
      NEW.email_attempts := 0;
      NEW.email_next_attempt_at := now();
    ELSE
      NEW.email_state := 'NONE';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_chapter_publish_notify()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_work_title text;
  v_work_published boolean;
  v_chapter_label text;
  v_has_pages boolean := false;
  v_follower record;
BEGIN
  -- Fire only on first transition to published_at IS NOT NULL.
  IF NEW.published_at IS NULL OR (OLD IS NOT NULL AND OLD.published_at IS NOT NULL) THEN
    RETURN NEW;
  END IF;

  -- Historical/backfill IMPORTER chapters without is_fresh_release must not spam followers.
  IF NEW.origin = 'IMPORTER' AND COALESCE(NEW.is_fresh_release, false) IS NOT TRUE THEN
    RETURN NEW;
  END IF;

  -- Only notify when the work itself is published and the chapter actually has pages.
  SELECT w.title, COALESCE(w.published, false)
    INTO v_work_title, v_work_published
    FROM public.works w
   WHERE w.id = NEW.work_id;

  IF NOT COALESCE(v_work_published, false) THEN
    RETURN NEW;
  END IF;

  IF to_regclass('public.pages') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM public.pages pg WHERE pg.chapter_id = NEW.id) INTO v_has_pages;
    IF NOT v_has_pages THEN
      RETURN NEW;
    END IF;
  END IF;

  v_chapter_label := COALESCE(NULLIF(trim(NEW.display_number), ''), NEW.number::text);

  FOR v_follower IN (
    SELECT l.user_id,
           COALESCE(p.inapp_new_chapters, true) AS inapp_enabled
      FROM public.library l
      LEFT JOIN public.member_notification_preferences p ON p.user_id = l.user_id
     WHERE l.work_id = NEW.work_id
       AND (l.following = true OR l.favorite = true)
  ) LOOP
    IF COALESCE(v_follower.inapp_enabled, true) THEN
      INSERT INTO public.notifications (
        user_id,
        kind,
        type,
        title,
        body,
        href,
        context,
        entity_type,
        entity_id,
        priority,
        dedupe_key
      ) VALUES (
        v_follower.user_id,
        'new_chapter',
        'NEW_CHAPTER',
        'Novo capítulo de ' || COALESCE(v_work_title, 'Obra') || ': #' || v_chapter_label,
        'O capítulo #' || v_chapter_label || ' de ' || COALESCE(v_work_title, 'Obra') || ' acabou de ser publicado no Project Nox.',
        '/ler/' || NEW.id,
        v_work_title,
        'CHAPTER',
        NEW.id::text,
        'NORMAL',
        'chapter_pub:' || NEW.id || ':' || v_follower.user_id
      )
      ON CONFLICT (user_id, dedupe_key) DO NOTHING;
    END IF;
  END LOOP;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Never block or fail chapter publication / Importer V3 on notification error.
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_chapter_published_notify ON public.chapters;
CREATE TRIGGER trg_chapter_published_notify
  AFTER INSERT OR UPDATE OF published_at ON public.chapters
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_chapter_publish_notify();
