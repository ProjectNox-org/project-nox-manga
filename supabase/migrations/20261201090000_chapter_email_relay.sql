-- Migration: durable chapter e-mail relay (NEW_CHAPTER / BULK_CHAPTERS)
--
-- Additive only. Applied in a single transaction (PostgreSQL DDL is
-- transactional); the test suite applies this whole file with one client.query.
-- Object order is mandatory: each object is referenced by a later one.
--
--   1. notification columns + due index
--   2. relay health table (idempotent/additive)
--   3. notification_email_payload  (owner-only, no app EXECUTE)
--   4. legacy trigger guard        (scoped types never touch scan_email_outbox)
--   5. guard_notification_email_state
--   6. enqueue_pending_chapter_emails_ysql (relay)
--   7. count_chapter_email_states_ysql
--   8. chapter_email_relay_health
--   9. requeue_chapter_email
--  10. marker + guard triggers
--  11. scan_email_outbox_ysql dependency (explicit; no-op where YSQL made it)
--  12. claim_scan_email_outbox_ysql calling the relay
--  13. dedicated NOLOGIN relay owner + least-privilege grants/ownership

-- 1. Durable state -----------------------------------------------------------

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS email_state text NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS email_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS email_last_error text,
  ADD COLUMN IF NOT EXISTS email_next_attempt_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_email_state_chk;
ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_email_state_chk
  CHECK (email_state IN ('NONE','PENDING','QUEUED','NO_ADDRESS','FAILED'));

CREATE INDEX IF NOT EXISTS idx_notifications_email_due
  ON public.notifications (email_next_attempt_at)
  WHERE email_state = 'PENDING';

-- 2. Relay health (single row, additive) -------------------------------------

CREATE TABLE IF NOT EXISTS public.notification_email_relay_health (
  id smallint PRIMARY KEY CHECK (id = 1),
  last_sqlstate text,
  last_ok_at timestamptz,
  last_failed_at timestamptz
);
ALTER TABLE public.notification_email_relay_health
  ADD COLUMN IF NOT EXISTS last_failed_at timestamptz;
INSERT INTO public.notification_email_relay_health (id) VALUES (1)
  ON CONFLICT (id) DO NOTHING;

-- Health is internal tooling: only the SECURITY DEFINER functions (owner) read
-- or write it. No policy means every non-owner role is denied by default.
ALTER TABLE public.notification_email_relay_health ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.notification_email_relay_health FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.notification_email_relay_health FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.notification_email_relay_health FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.notification_email_relay_health FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.notification_email_relay_health FROM nox_app';
  END IF;
END $do$;

-- 3. Payload: extracted from trg_notification_derive_email -------------------
-- Mechanical extraction: NEW. -> p., early RETURN NEW -> RETURN NULL::jsonb,
-- final INSERT/RETURN NEW -> the jsonb object. SECURITY INVOKER and no app
-- EXECUTE: only the SECURITY DEFINER relay (same owner) may call it.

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
  v_idempotency_key text;
  v_badge_color text := '#b59af5';
  v_badge_bg text := 'rgba(181, 154, 245, 0.14)';
  v_badge_border text := 'rgba(181, 154, 245, 0.4)';
  v_badge_text text := 'NOTIFICAÇÃO';
  v_cta_label text := 'Acessar no Project Nox';
  v_url text;
  v_priority text := 'NORMAL';
BEGIN
  -- A. Obter e-mail do destinatário via auth.users
  SELECT email INTO v_email
  FROM auth.users
  WHERE id = p.user_id;

  IF v_email IS NULL OR length(trim(v_email)) = 0 THEN
    RETURN NULL::jsonb;
  END IF;

  -- B. Obter nome do usuário
  SELECT COALESCE(display_name, username, 'Membro') INTO v_username
  FROM public.members
  WHERE id = p.user_id;

  -- Legacy notifications may omit type/title; use a non-null generic subject.
  v_username := COALESCE(v_username, 'Membro');
  v_subject := '[Project Nox] ' || COALESCE(NULLIF(p.title, ''), 'Nova notificação');

  -- C. Chave de idempotência estrita derivada do notification_id
  v_idempotency_key := 'email:notif:' || p.id;

  -- D. Mapear template e prioridade por tipo de notificação
  IF p.kind = 'pipeline_stage_available' OR p.type IN ('TASK_ASSIGNED', 'STAGE_READY', 'QC_ISSUE', 'REWORK', 'MENTION', 'ROLE_MENTION', 'TICKET_SCAN_APPLICATION', 'TICKET_MODERATION') THEN
    v_priority := 'HIGH';
  ELSIF p.type IN ('BULK_CHAPTERS', 'TEST') THEN
    v_priority := 'LOW';
  ELSE
    v_priority := COALESCE(p.priority, 'NORMAL');
    IF v_priority NOT IN ('HIGH', 'NORMAL', 'LOW') THEN
      v_priority := 'NORMAL';
    END IF;
  END IF;

  IF p.kind = 'pipeline_stage_available' THEN
    IF p.title ILIKE '%retrabalho%' THEN
      v_badge_color := '#ef4444';
      v_badge_bg := 'rgba(239, 68, 68, 0.14)';
      v_badge_border := 'rgba(239, 68, 68, 0.4)';
      v_badge_text := 'RETRABALHO SOLICITADO';
    ELSIF p.title ILIKE '%fila%' THEN
      v_badge_color := '#f59e0b';
      v_badge_bg := 'rgba(245, 158, 11, 0.14)';
      v_badge_border := 'rgba(245, 158, 11, 0.4)';
      v_badge_text := 'FILA DE PRODUÇÃO';
    ELSIF p.title ILIKE '%aprovação%' OR p.title ILIKE '%pré aprovado%' THEN
      v_badge_color := '#10b981';
      v_badge_bg := 'rgba(16, 185, 129, 0.14)';
      v_badge_border := 'rgba(16, 185, 129, 0.4)';
      v_badge_text := 'PRÉ-APROVADO';
    ELSE
      v_badge_color := '#6366f1';
      v_badge_bg := 'rgba(99, 102, 241, 0.14)';
      v_badge_border := 'rgba(99, 102, 241, 0.4)';
      v_badge_text := 'ETAPA DO PIPELINE';
    END IF;
    v_subject := '[Scan] ' || COALESCE(p.title, 'Etapa disponível no Pipeline');
    v_cta_label := 'Reivindicar Etapa no Pipeline';
  ELSIF p.type = 'LEVEL_UP' THEN
    v_badge_color := '#eab308';
    v_badge_bg := 'rgba(234, 179, 8, 0.14)';
    v_badge_border := 'rgba(234, 179, 8, 0.4)';
    v_badge_text := 'LEVEL UP!';
    v_subject := 'Parabéns! ' || COALESCE(p.title, 'Você alcançou um novo nível no Project Nox!');
    v_cta_label := 'Ver Meu Perfil e Recompensas';
  ELSIF p.type = 'ACHIEVEMENT' THEN
    v_badge_color := '#f59e0b';
    v_badge_bg := 'rgba(245, 158, 11, 0.14)';
    v_badge_border := 'rgba(245, 158, 11, 0.4)';
    v_badge_text := 'CONQUISTA DESBLOQUEADA';
    v_subject := 'Nova conquista: ' || COALESCE(p.title, 'Conquista Nox');
    v_cta_label := 'Ver Minhas Conquistas';
  ELSIF p.type = 'NEW_CHAPTER' OR p.type = 'CHAPTER_PUBLISHED' THEN
    v_badge_color := '#10b981';
    v_badge_bg := 'rgba(16, 185, 129, 0.14)';
    v_badge_border := 'rgba(16, 185, 129, 0.4)';
    v_badge_text := 'NOVO CAPÍTULO';
    v_subject := 'Novo capítulo disponível: ' || COALESCE(p.title, 'Novo capítulo');
    v_cta_label := 'Ler Capítulo Agora';
  ELSIF p.type = 'MENTION' OR p.type = 'ROLE_MENTION' THEN
    v_badge_color := '#818cf8';
    v_badge_bg := 'rgba(129, 140, 248, 0.14)';
    v_badge_border := 'rgba(129, 140, 248, 0.4)';
    v_badge_text := CASE WHEN p.type = 'ROLE_MENTION' THEN 'MENÇÃO DE CARGO' ELSE 'MENÇÃO DIRETA' END;
    v_subject := 'Você recebeu uma menção no Project Nox';
    v_cta_label := 'Ver Mensagem na Plataforma';
  ELSIF p.type = 'REPLY_CHAT' OR p.type = 'REPLY_COMMENT' THEN
    v_badge_color := '#38bdf8';
    v_badge_bg := 'rgba(56, 189, 248, 0.14)';
    v_badge_border := 'rgba(56, 189, 248, 0.4)';
    v_badge_text := CASE WHEN p.type = 'REPLY_CHAT' THEN 'RESPOSTA NO CHAT' ELSE 'RESPOSTA EM COMENTÁRIO' END;
    v_subject := 'Nova resposta para você no Project Nox';
    v_cta_label := 'Ver Resposta';
  ELSIF p.type IN ('TASK_ASSIGNED', 'STAGE_READY', 'QC_ISSUE', 'REWORK') THEN
    v_badge_color := CASE WHEN p.type IN ('QC_ISSUE', 'REWORK') THEN '#ef4444' ELSE '#8b5cf6' END;
    v_badge_bg := CASE WHEN p.type IN ('QC_ISSUE', 'REWORK') THEN 'rgba(239, 68, 68, 0.14)' ELSE 'rgba(139, 92, 246, 0.14)' END;
    v_badge_border := CASE WHEN p.type IN ('QC_ISSUE', 'REWORK') THEN 'rgba(239, 68, 68, 0.4)' ELSE 'rgba(139, 92, 246, 0.4)' END;
    v_badge_text := CASE WHEN p.type = 'REWORK' THEN 'RETRABALHO SOLICITADO' WHEN p.type = 'QC_ISSUE' THEN 'QC PENDENTE' ELSE 'TAREFA DE PRODUÇÃO' END;
    v_subject := '[Scan] ' || COALESCE(p.title, 'Atualização de Produção');
    v_cta_label := 'Abrir Tarefa no Painel da Scan';
  ELSIF p.type IN ('APPLICATION', 'APPLICATION_UPDATE') THEN
    v_badge_color := '#ec4899';
    v_badge_bg := 'rgba(236, 72, 153, 0.14)';
    v_badge_border := 'rgba(236, 72, 153, 0.4)';
    v_badge_text := 'RECRUTAMENTO DE SCAN';
    v_subject := '[Scan] ' || COALESCE(p.title, 'Candidatura de Membro');
    v_cta_label := 'Ver Candidatura na Scan';
  ELSIF p.type = 'TICKET_SCAN_APPLICATION' THEN
    v_badge_color := '#dfc28d';
    v_badge_bg := 'rgba(223, 194, 141, 0.14)';
    v_badge_border := 'rgba(223, 194, 141, 0.45)';
    v_badge_text := 'INSCRIÇÃO DE SCAN';
    v_subject := '[Project Nox] Nova Parceria de Scan: ' || COALESCE(p.context, p.title);
    v_cta_label := 'Revisar Inscrição no Painel';
  ELSIF p.type = 'TICKET_REPORT' THEN
    v_badge_color := '#f59e0b';
    v_badge_bg := 'rgba(245, 158, 11, 0.14)';
    v_badge_border := 'rgba(245, 158, 11, 0.4)';
    v_badge_text := 'RELATÓRIO DE CONTEÚDO';
    v_subject := '[Project Nox] Relatório de Conteúdo: ' || COALESCE(p.context, p.title);
    v_cta_label := 'Verificar Relatório no Painel';
  ELSIF p.type = 'TICKET_MODERATION' THEN
    v_badge_color := '#ef4444';
    v_badge_bg := 'rgba(239, 68, 68, 0.14)';
    v_badge_border := 'rgba(239, 68, 68, 0.4)';
    v_badge_text := 'OCORRÊNCIA DE MODERAÇÃO';
    v_subject := '[Project Nox] Moderação de Conteúdo: ' || COALESCE(p.context, p.title);
    v_cta_label := 'Analisar Ocorrência no Painel';
  END IF;

  v_url := 'https://manga.project-nox-awerkori.workers.dev' || COALESCE(p.href, '/notificacoes');

  -- E. Gerar HTML do e-mail com layout unificado, PROJECT (dourado) e NOX (roxo) perfeitamente centralizados
  v_html := '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>'
    || '<body style="margin:0;padding:0;background-color:#07080d;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#f4f1f8;-webkit-font-smoothing:antialiased;">'
    || '<table width="100%" cellspacing="0" cellpadding="0" style="background-color:#07080d;min-height:100vh;padding:36px 12px;"><tr><td align="center" style="padding:0;">'
    || '<table width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background-color:#0f111a;border:1px solid #23273a;border-radius:16px;overflow:hidden;box-shadow:0 20px 48px rgba(0,0,0,0.7);">'
    -- Header centralizado
    || '<tr><td style="padding:32px 28px 24px 28px;background:linear-gradient(180deg,rgba(139,92,246,0.12) 0%,rgba(15,17,26,0.8) 100%);border-bottom:1px solid #1f2334;text-align:center;">'
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:0 auto;text-align:center;"><tr><td align="center" style="text-align:center;">'
    || '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:13px;font-weight:800;letter-spacing:0.26em;color:#dfc28d;text-transform:uppercase;line-height:1.1;margin:0 auto;padding-left:0.26em;text-align:center;">PROJECT</div>'
    || '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:24px;font-weight:900;letter-spacing:0.22em;color:#b59af5;text-transform:uppercase;line-height:1.1;margin:4px auto 0 auto;padding-left:0.22em;text-align:center;">NOX</div>'
    || '</td></tr></table>'
    -- Badge centralizada abaixo do logo
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:16px auto 0 auto;text-align:center;"><tr>'
    || '<td align="center" style="background-color:' || v_badge_bg || ';border:1px solid ' || v_badge_border || ';border-radius:9999px;padding:6px 18px;text-align:center;">'
    || '<span style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:11px;font-weight:800;color:' || v_badge_color || ';text-transform:uppercase;letter-spacing:0.08em;display:inline-block;line-height:1.2;">' || v_badge_text || '</span>'
    || '</td></tr></table>'
    || '</td></tr>'
    -- Body
    || '<tr><td style="padding:32px 36px 36px 36px;">'
    || '<p style="margin:0 0 16px 0;font-size:15px;color:#9e9aa8;line-height:1.5;">Olá, <strong style="color:#ffffff;">' || public.fn_html_escape(v_username) || '</strong>,</p>'
    || '<h1 style="margin:0 0 16px 0;font-size:21px;font-weight:800;color:#ffffff;line-height:1.35;letter-spacing:-0.01em;">' || public.fn_html_escape(COALESCE(p.title, 'Notificação')) || '</h1>'
    || CASE WHEN p.context IS NOT NULL AND length(trim(p.context)) > 0 THEN '<div style="margin:0 0 18px 0;display:inline-block;background:#151827;border:1px solid rgba(181,154,245,0.25);padding:5px 12px;border-radius:6px;font-size:12px;color:#c4b5fd;font-weight:700;">' || public.fn_html_escape(p.context) || '</div>' ELSE '' END
    || '<div style="background-color:#131624;border:1px solid #23273a;border-left:3px solid ' || v_badge_color || ';border-radius:8px;padding:18px 20px;margin:16px 0 24px 0;color:#d5d0e2;font-size:14.5px;line-height:1.65;">'
    || public.fn_html_escape(COALESCE(p.body, 'Você possui uma nova atualização.'))
    || '</div>'
    -- CTA Button
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:28px auto 8px auto;"><tr>'
    || '<td align="center" style="border-radius:10px;background-color:#7c3aed;">'
    || '<a href="' || public.fn_html_escape(v_url) || '" target="_blank" style="display:inline-block;padding:14px 34px;font-size:14.5px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;background:linear-gradient(135deg,#8b5cf6 0%,#6d28d9 100%);border:1px solid #9061f9;letter-spacing:0.02em;text-align:center;box-shadow:0 4px 14px rgba(124,58,237,0.35);">'
    || v_cta_label || ' &rarr;</a>'
    || '</td></tr></table>'
    -- Fallback link
    || '<div style="margin:28px 0 0 0;padding-top:20px;border-top:1px solid #1c2030;">'
    || '<p style="margin:0 0 8px 0;font-size:12px;color:#787484;line-height:1.5;text-align:center;">Se o botão acima não abrir, copie e cole o link no seu navegador:</p>'
    || '<div style="background:#090a10;border:1px solid #1c2030;border-radius:6px;padding:10px 14px;font-size:11px;color:#b59af5;font-family:monospace;word-break:break-all;text-align:center;line-height:1.45;">' || public.fn_html_escape(v_url) || '</div>'
    || '</div>'
    || '</td></tr>'
    -- Footer
    || '<tr><td style="padding:22px 32px;background-color:#0b0c13;border-top:1px solid #1a1c2b;font-size:12px;color:#6f6b7c;text-align:center;line-height:1.6;">'
    || '<p style="margin:0 0 4px 0;">Histórias que nascem nas sombras e conquistam a noite.</p>'
    || '<p style="margin:0;font-size:11px;color:#4b4756;">Project Nox &bull; manga.project-nox-awerkori.workers.dev</p>'
    || '</td></tr></table></td></tr></table></body></html>';

  RETURN jsonb_build_object(
    'email', v_email,
    'username', v_username,
    'subject', v_subject,
    'html', v_html,
    'priority', v_priority
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.notification_email_payload(public.notifications) FROM PUBLIC;

-- 4. Legacy trigger: strict guard, rest of the body byte-for-byte unchanged ---

CREATE OR REPLACE FUNCTION public.trg_notification_derive_email()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_email text;
  v_username text;
  v_subject text;
  v_html text;
  v_idempotency_key text;
  v_badge_color text := '#b59af5';
  v_badge_bg text := 'rgba(181, 154, 245, 0.14)';
  v_badge_border text := 'rgba(181, 154, 245, 0.4)';
  v_badge_text text := 'NOTIFICAÇÃO';
  v_cta_label text := 'Acessar no Project Nox';
  v_url text;
  v_priority text := 'NORMAL';
BEGIN
  -- Scoped chapter types are owned by the relay; the legacy queue must not see them.
  IF NEW.type IN ('NEW_CHAPTER','BULK_CHAPTERS') THEN
    RETURN NEW;
  END IF;

  -- A. Obter e-mail do destinatário via auth.users
  SELECT email INTO v_email
  FROM auth.users
  WHERE id = NEW.user_id;

  IF v_email IS NULL OR length(trim(v_email)) = 0 THEN
    RETURN NEW;
  END IF;

  -- B. Obter nome do usuário
  SELECT COALESCE(display_name, username, 'Membro') INTO v_username
  FROM public.members
  WHERE id = NEW.user_id;

  -- Legacy notifications may omit type/title; use a non-null generic subject.
  v_username := COALESCE(v_username, 'Membro');
  v_subject := '[Project Nox] ' || COALESCE(NULLIF(NEW.title, ''), 'Nova notificação');

  -- C. Chave de idempotência estrita derivada do notification_id
  v_idempotency_key := 'email:notif:' || NEW.id;

  -- D. Mapear template e prioridade por tipo de notificação
  IF NEW.kind = 'pipeline_stage_available' OR NEW.type IN ('TASK_ASSIGNED', 'STAGE_READY', 'QC_ISSUE', 'REWORK', 'MENTION', 'ROLE_MENTION', 'TICKET_SCAN_APPLICATION', 'TICKET_MODERATION') THEN
    v_priority := 'HIGH';
  ELSIF NEW.type IN ('BULK_CHAPTERS', 'TEST') THEN
    v_priority := 'LOW';
  ELSE
    v_priority := COALESCE(NEW.priority, 'NORMAL');
    IF v_priority NOT IN ('HIGH', 'NORMAL', 'LOW') THEN
      v_priority := 'NORMAL';
    END IF;
  END IF;

  IF NEW.kind = 'pipeline_stage_available' THEN
    IF NEW.title ILIKE '%retrabalho%' THEN
      v_badge_color := '#ef4444';
      v_badge_bg := 'rgba(239, 68, 68, 0.14)';
      v_badge_border := 'rgba(239, 68, 68, 0.4)';
      v_badge_text := 'RETRABALHO SOLICITADO';
    ELSIF NEW.title ILIKE '%fila%' THEN
      v_badge_color := '#f59e0b';
      v_badge_bg := 'rgba(245, 158, 11, 0.14)';
      v_badge_border := 'rgba(245, 158, 11, 0.4)';
      v_badge_text := 'FILA DE PRODUÇÃO';
    ELSIF NEW.title ILIKE '%aprovação%' OR NEW.title ILIKE '%pré aprovado%' THEN
      v_badge_color := '#10b981';
      v_badge_bg := 'rgba(16, 185, 129, 0.14)';
      v_badge_border := 'rgba(16, 185, 129, 0.4)';
      v_badge_text := 'PRÉ-APROVADO';
    ELSE
      v_badge_color := '#6366f1';
      v_badge_bg := 'rgba(99, 102, 241, 0.14)';
      v_badge_border := 'rgba(99, 102, 241, 0.4)';
      v_badge_text := 'ETAPA DO PIPELINE';
    END IF;
    v_subject := '[Scan] ' || COALESCE(NEW.title, 'Etapa disponível no Pipeline');
    v_cta_label := 'Reivindicar Etapa no Pipeline';
  ELSIF NEW.type = 'LEVEL_UP' THEN
    v_badge_color := '#eab308';
    v_badge_bg := 'rgba(234, 179, 8, 0.14)';
    v_badge_border := 'rgba(234, 179, 8, 0.4)';
    v_badge_text := 'LEVEL UP!';
    v_subject := 'Parabéns! ' || COALESCE(NEW.title, 'Você alcançou um novo nível no Project Nox!');
    v_cta_label := 'Ver Meu Perfil e Recompensas';
  ELSIF NEW.type = 'ACHIEVEMENT' THEN
    v_badge_color := '#f59e0b';
    v_badge_bg := 'rgba(245, 158, 11, 0.14)';
    v_badge_border := 'rgba(245, 158, 11, 0.4)';
    v_badge_text := 'CONQUISTA DESBLOQUEADA';
    v_subject := 'Nova conquista: ' || COALESCE(NEW.title, 'Conquista Nox');
    v_cta_label := 'Ver Minhas Conquistas';
  ELSIF NEW.type = 'NEW_CHAPTER' OR NEW.type = 'CHAPTER_PUBLISHED' THEN
    v_badge_color := '#10b981';
    v_badge_bg := 'rgba(16, 185, 129, 0.14)';
    v_badge_border := 'rgba(16, 185, 129, 0.4)';
    v_badge_text := 'NOVO CAPÍTULO';
    v_subject := 'Novo capítulo disponível: ' || COALESCE(NEW.title, 'Novo capítulo');
    v_cta_label := 'Ler Capítulo Agora';
  ELSIF NEW.type = 'MENTION' OR NEW.type = 'ROLE_MENTION' THEN
    v_badge_color := '#818cf8';
    v_badge_bg := 'rgba(129, 140, 248, 0.14)';
    v_badge_border := 'rgba(129, 140, 248, 0.4)';
    v_badge_text := CASE WHEN NEW.type = 'ROLE_MENTION' THEN 'MENÇÃO DE CARGO' ELSE 'MENÇÃO DIRETA' END;
    v_subject := 'Você recebeu uma menção no Project Nox';
    v_cta_label := 'Ver Mensagem na Plataforma';
  ELSIF NEW.type = 'REPLY_CHAT' OR NEW.type = 'REPLY_COMMENT' THEN
    v_badge_color := '#38bdf8';
    v_badge_bg := 'rgba(56, 189, 248, 0.14)';
    v_badge_border := 'rgba(56, 189, 248, 0.4)';
    v_badge_text := CASE WHEN NEW.type = 'REPLY_CHAT' THEN 'RESPOSTA NO CHAT' ELSE 'RESPOSTA EM COMENTÁRIO' END;
    v_subject := 'Nova resposta para você no Project Nox';
    v_cta_label := 'Ver Resposta';
  ELSIF NEW.type IN ('TASK_ASSIGNED', 'STAGE_READY', 'QC_ISSUE', 'REWORK') THEN
    v_badge_color := CASE WHEN NEW.type IN ('QC_ISSUE', 'REWORK') THEN '#ef4444' ELSE '#8b5cf6' END;
    v_badge_bg := CASE WHEN NEW.type IN ('QC_ISSUE', 'REWORK') THEN 'rgba(239, 68, 68, 0.14)' ELSE 'rgba(139, 92, 246, 0.14)' END;
    v_badge_border := CASE WHEN NEW.type IN ('QC_ISSUE', 'REWORK') THEN 'rgba(239, 68, 68, 0.4)' ELSE 'rgba(139, 92, 246, 0.4)' END;
    v_badge_text := CASE WHEN NEW.type = 'REWORK' THEN 'RETRABALHO SOLICITADO' WHEN NEW.type = 'QC_ISSUE' THEN 'QC PENDENTE' ELSE 'TAREFA DE PRODUÇÃO' END;
    v_subject := '[Scan] ' || COALESCE(NEW.title, 'Atualização de Produção');
    v_cta_label := 'Abrir Tarefa no Painel da Scan';
  ELSIF NEW.type IN ('APPLICATION', 'APPLICATION_UPDATE') THEN
    v_badge_color := '#ec4899';
    v_badge_bg := 'rgba(236, 72, 153, 0.14)';
    v_badge_border := 'rgba(236, 72, 153, 0.4)';
    v_badge_text := 'RECRUTAMENTO DE SCAN';
    v_subject := '[Scan] ' || COALESCE(NEW.title, 'Candidatura de Membro');
    v_cta_label := 'Ver Candidatura na Scan';
  ELSIF NEW.type = 'TICKET_SCAN_APPLICATION' THEN
    v_badge_color := '#dfc28d';
    v_badge_bg := 'rgba(223, 194, 141, 0.14)';
    v_badge_border := 'rgba(223, 194, 141, 0.45)';
    v_badge_text := 'INSCRIÇÃO DE SCAN';
    v_subject := '[Project Nox] Nova Parceria de Scan: ' || COALESCE(NEW.context, NEW.title);
    v_cta_label := 'Revisar Inscrição no Painel';
  ELSIF NEW.type = 'TICKET_REPORT' THEN
    v_badge_color := '#f59e0b';
    v_badge_bg := 'rgba(245, 158, 11, 0.14)';
    v_badge_border := 'rgba(245, 158, 11, 0.4)';
    v_badge_text := 'RELATÓRIO DE CONTEÚDO';
    v_subject := '[Project Nox] Relatório de Conteúdo: ' || COALESCE(NEW.context, NEW.title);
    v_cta_label := 'Verificar Relatório no Painel';
  ELSIF NEW.type = 'TICKET_MODERATION' THEN
    v_badge_color := '#ef4444';
    v_badge_bg := 'rgba(239, 68, 68, 0.14)';
    v_badge_border := 'rgba(239, 68, 68, 0.4)';
    v_badge_text := 'OCORRÊNCIA DE MODERAÇÃO';
    v_subject := '[Project Nox] Moderação de Conteúdo: ' || COALESCE(NEW.context, NEW.title);
    v_cta_label := 'Analisar Ocorrência no Painel';
  END IF;

  v_url := 'https://manga.project-nox-awerkori.workers.dev' || COALESCE(NEW.href, '/notificacoes');

  -- E. Gerar HTML do e-mail com layout unificado, PROJECT (dourado) e NOX (roxo) perfeitamente centralizados
  v_html := '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>'
    || '<body style="margin:0;padding:0;background-color:#07080d;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;color:#f4f1f8;-webkit-font-smoothing:antialiased;">'
    || '<table width="100%" cellspacing="0" cellpadding="0" style="background-color:#07080d;min-height:100vh;padding:36px 12px;"><tr><td align="center" style="padding:0;">'
    || '<table width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background-color:#0f111a;border:1px solid #23273a;border-radius:16px;overflow:hidden;box-shadow:0 20px 48px rgba(0,0,0,0.7);">'
    -- Header centralizado
    || '<tr><td style="padding:32px 28px 24px 28px;background:linear-gradient(180deg,rgba(139,92,246,0.12) 0%,rgba(15,17,26,0.8) 100%);border-bottom:1px solid #1f2334;text-align:center;">'
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:0 auto;text-align:center;"><tr><td align="center" style="text-align:center;">'
    || '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:13px;font-weight:800;letter-spacing:0.26em;color:#dfc28d;text-transform:uppercase;line-height:1.1;margin:0 auto;padding-left:0.26em;text-align:center;">PROJECT</div>'
    || '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:24px;font-weight:900;letter-spacing:0.22em;color:#b59af5;text-transform:uppercase;line-height:1.1;margin:4px auto 0 auto;padding-left:0.22em;text-align:center;">NOX</div>'
    || '</td></tr></table>'
    -- Badge centralizada abaixo do logo
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:16px auto 0 auto;text-align:center;"><tr>'
    || '<td align="center" style="background-color:' || v_badge_bg || ';border:1px solid ' || v_badge_border || ';border-radius:9999px;padding:6px 18px;text-align:center;">'
    || '<span style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-size:11px;font-weight:800;color:' || v_badge_color || ';text-transform:uppercase;letter-spacing:0.08em;display:inline-block;line-height:1.2;">' || v_badge_text || '</span>'
    || '</td></tr></table>'
    || '</td></tr>'
    -- Body
    || '<tr><td style="padding:32px 36px 36px 36px;">'
    || '<p style="margin:0 0 16px 0;font-size:15px;color:#9e9aa8;line-height:1.5;">Olá, <strong style="color:#ffffff;">' || public.fn_html_escape(v_username) || '</strong>,</p>'
    || '<h1 style="margin:0 0 16px 0;font-size:21px;font-weight:800;color:#ffffff;line-height:1.35;letter-spacing:-0.01em;">' || public.fn_html_escape(COALESCE(NEW.title, 'Notificação')) || '</h1>'
    || CASE WHEN NEW.context IS NOT NULL AND length(trim(NEW.context)) > 0 THEN '<div style="margin:0 0 18px 0;display:inline-block;background:#151827;border:1px solid rgba(181,154,245,0.25);padding:5px 12px;border-radius:6px;font-size:12px;color:#c4b5fd;font-weight:700;">' || public.fn_html_escape(NEW.context) || '</div>' ELSE '' END
    || '<div style="background-color:#131624;border:1px solid #23273a;border-left:3px solid ' || v_badge_color || ';border-radius:8px;padding:18px 20px;margin:16px 0 24px 0;color:#d5d0e2;font-size:14.5px;line-height:1.65;">'
    || public.fn_html_escape(COALESCE(NEW.body, 'Você possui uma nova atualização.'))
    || '</div>'
    -- CTA Button
    || '<table role="presentation" cellspacing="0" cellpadding="0" align="center" style="margin:28px auto 8px auto;"><tr>'
    || '<td align="center" style="border-radius:10px;background-color:#7c3aed;">'
    || '<a href="' || public.fn_html_escape(v_url) || '" target="_blank" style="display:inline-block;padding:14px 34px;font-size:14.5px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:10px;background:linear-gradient(135deg,#8b5cf6 0%,#6d28d9 100%);border:1px solid #9061f9;letter-spacing:0.02em;text-align:center;box-shadow:0 4px 14px rgba(124,58,237,0.35);">'
    || v_cta_label || ' &rarr;</a>'
    || '</td></tr></table>'
    -- Fallback link
    || '<div style="margin:28px 0 0 0;padding-top:20px;border-top:1px solid #1c2030;">'
    || '<p style="margin:0 0 8px 0;font-size:12px;color:#787484;line-height:1.5;text-align:center;">Se o botão acima não abrir, copie e cole o link no seu navegador:</p>'
    || '<div style="background:#090a10;border:1px solid #1c2030;border-radius:6px;padding:10px 14px;font-size:11px;color:#b59af5;font-family:monospace;word-break:break-all;text-align:center;line-height:1.45;">' || public.fn_html_escape(v_url) || '</div>'
    || '</div>'
    || '</td></tr>'
    -- Footer
    || '<tr><td style="padding:22px 32px;background-color:#0b0c13;border-top:1px solid #1a1c2b;font-size:12px;color:#6f6b7c;text-align:center;line-height:1.6;">'
    || '<p style="margin:0 0 4px 0;">Histórias que nascem nas sombras e conquistam a noite.</p>'
    || '<p style="margin:0;font-size:11px;color:#4b4756;">Project Nox &bull; manga.project-nox-awerkori.workers.dev</p>'
    || '</td></tr></table></td></tr></table></body></html>';

  -- F. Inserir na outbox (idempotência absoluta por idempotency_key e prioridade associada)
  INSERT INTO public.scan_email_outbox (
    notification_id,
    scan_id,
    recipient_user_id,
    recipient_email,
    subject,
    html_body,
    status,
    delivery_status,
    priority,
    idempotency_key,
    attempts
  ) VALUES (
    NEW.id,
    NEW.scan_id,
    NEW.user_id,
    v_email,
    v_subject,
    v_html,
    'PENDING',
    'QUEUED',
    v_priority,
    v_idempotency_key,
    0
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN NEW;
END;
$function$;

-- 5. Guard: app may not change internal e-mail state, even with table UPDATE ---

CREATE OR REPLACE FUNCTION public.guard_notification_email_state() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_table_owner text;
  v_owner_is_app boolean;
BEGIN
  -- Explicit allow-list, checked by exact identity (never membership, never a
  -- forgeable GUC): only the notifications table owner (migrations/ops) and the
  -- dedicated relay owner may change internal e-mail state. If the table was
  -- ever re-owned by an API role, fail closed even for that owner: no app role
  -- may gain the internal-state path through ownership.
  SELECT r.rolname INTO v_table_owner
    FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
   WHERE c.oid = 'public.notifications'::regclass;
  v_owner_is_app := v_table_owner IN ('nox_app', 'anon', 'authenticated', 'service_role');

  IF (v_owner_is_app
      OR current_user::text NOT IN (COALESCE(v_table_owner, ''), 'notification_email_relay'))
     AND (NEW.email_state        IS DISTINCT FROM OLD.email_state
       OR NEW.email_attempts     IS DISTINCT FROM OLD.email_attempts
       OR NEW.email_last_error   IS DISTINCT FROM OLD.email_last_error
       OR NEW.email_next_attempt_at IS DISTINCT FROM OLD.email_next_attempt_at) THEN
    RAISE EXCEPTION 'NOTIFICATION_EMAIL_STATE_PROTECTED' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- 6. Relay: one row at a time, SQLSTATE classification, no loop abort ----------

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
      v_payload := public.notification_email_payload(r);

      IF v_payload IS NULL THEN
        UPDATE public.notifications
           SET email_state = 'NO_ADDRESS', email_last_error = 'NO_EMAIL'
         WHERE id = r.id;
      ELSE
        INSERT INTO public.scan_email_outbox_ysql (
          scan_id, recipient_user_id, recipient_email, subject, html_body, priority, idempotency_key
        ) VALUES (
          NULL, r.user_id, v_payload->>'email', v_payload->>'subject',
          v_payload->>'html', v_payload->>'priority', 'email:' || r.id
        )
        ON CONFLICT (idempotency_key) DO NOTHING;

        -- The conflicting row owns the key. A pre-existing terminal row means
        -- nothing will ever be delivered for it: marking QUEUED here would lie.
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
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;   -- never MESSAGE_TEXT
      v_transient := v_state LIKE '08%' OR v_state LIKE '40%' OR v_state LIKE '53%'
                  OR v_state LIKE '57%' OR v_state LIKE '58%';
      v_terminal  := NOT v_transient OR r.email_attempts + 1 >= 5;

      BEGIN   -- persist state first, even if health write fails
        UPDATE public.notifications
           SET email_attempts = email_attempts + 1,
               email_last_error = CASE WHEN NOT v_terminal THEN v_state
                                       WHEN v_transient THEN 'MAX_ATTEMPTS:' || v_state
                                       ELSE 'PERMANENT:' || v_state END,
               email_state = CASE WHEN v_terminal THEN 'FAILED' ELSE 'PENDING' END,
               email_next_attempt_at = CASE WHEN v_terminal THEN email_next_attempt_at
                                            ELSE now() + LEAST(3600, 60 * power(2, r.email_attempts + 1)) * interval '1 second' END
         WHERE id = r.id;
      EXCEPTION WHEN OTHERS THEN NULL;   -- never lose the other rows' FAILED state
      END;

      IF v_terminal THEN
        BEGIN   -- health is best-effort and only on terminal failures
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

-- 7. Counts (no PII) ---------------------------------------------------------

CREATE OR REPLACE FUNCTION public.count_chapter_email_states_ysql()
RETURNS TABLE(failed integer, no_address integer, pending integer, oldest_pending_seconds integer)
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT count(*) FILTER (WHERE n.email_state = 'FAILED')::int,
         count(*) FILTER (WHERE n.email_state = 'NO_ADDRESS')::int,
         count(*) FILTER (WHERE n.email_state = 'PENDING')::int,
         COALESCE(EXTRACT(EPOCH FROM now() - min(n.created_at) FILTER (WHERE n.email_state = 'PENDING'))::int, 0)
    FROM public.notifications n;
$$;

-- 8. Health view -------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.chapter_email_relay_health()
RETURNS TABLE(ok boolean, last_sqlstate text, since timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT h.last_sqlstate IS NULL, h.last_sqlstate,
         COALESCE(h.last_failed_at, h.last_ok_at)
    FROM public.notification_email_relay_health h
   WHERE h.id = 1;
$$;

-- 9. Auditable manual resolution of a terminal chapter e-mail -----------------

CREATE OR REPLACE FUNCTION public.requeue_chapter_email(p_id uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) = 0 OR length(p_reason) > 120 THEN
    RETURN false;
  END IF;

  UPDATE public.notifications
     SET email_state = 'PENDING',
         email_attempts = 0,
         email_next_attempt_at = now(),
         email_last_error = left('MANUAL:' || p_reason || '|prev:' || COALESCE(email_last_error, ''), 500)
   WHERE id = p_id
     AND type IN ('NEW_CHAPTER','BULK_CHAPTERS')
     AND email_state IN ('FAILED','NO_ADDRESS');

  RETURN FOUND;
END;
$$;

-- 10. Marker + guard triggers ------------------------------------------------

CREATE OR REPLACE FUNCTION public.mark_notification_email_pending() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.type IN ('NEW_CHAPTER','BULK_CHAPTERS') THEN
    NEW.email_state := 'PENDING';
    NEW.email_attempts := 0;
    NEW.email_next_attempt_at := now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notifications_email_state ON public.notifications;
CREATE TRIGGER trg_notifications_email_state
  BEFORE INSERT ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.mark_notification_email_pending();

DROP TRIGGER IF EXISTS trg_notifications_email_state_guard ON public.notifications;
CREATE TRIGGER trg_notifications_email_state_guard
  BEFORE UPDATE ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.guard_notification_email_state();

-- 11. Scan queue dependency ---------------------------------------------------
-- The claim below declares RETURNS SETOF public.scan_email_outbox_ysql, so the
-- type must exist when this file is applied. The canonical creator is
-- yugabyte/migrations/20261003030000_scan_notifications_mentions_ysql.sql; a
-- PostgreSQL-only deployment (npm run db:test, local PG) never runs that track.
-- Create the identical shape HERE only when the table is absent; where YSQL
-- already made it the CREATE is skipped and no column/constraint is touched.
-- The lockdown below is applied either way: an existing queue must not stay
-- open to API roles. This is an explicit dependency, not a silent skip: the
-- claim is always built.

DO $do$ BEGIN
  IF to_regclass('public.scan_email_outbox_ysql') IS NULL THEN
    CREATE TABLE public.scan_email_outbox_ysql (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid REFERENCES public.scans(id) ON DELETE CASCADE,
      recipient_user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      recipient_email text NOT NULL,
      subject text NOT NULL,
      html_body text NOT NULL,
      status text NOT NULL DEFAULT 'PENDING',
      delivery_status text NOT NULL DEFAULT 'QUEUED',
      priority text NOT NULL DEFAULT 'NORMAL',
      attempts integer NOT NULL DEFAULT 0,
      last_error text,
      idempotency_key text NOT NULL UNIQUE,
      scheduled_at timestamptz NOT NULL DEFAULT now(),
      send_started_at timestamptz,
      provider_request_key text,
      provider_message_id text,
      lease_expires_at timestamptz,
      worker_id text,
      sent_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX idx_scan_email_outbox_ysql_queue
      ON public.scan_email_outbox_ysql(status, priority, scheduled_at, created_at);
  END IF;
END $do$;

-- Lockdown applies whether this migration created the table or another track
-- did; an existing queue must not stay readable by API roles. The owner keeps
-- access (RLS bypass); no role receives a broad grant.
ALTER TABLE public.scan_email_outbox_ysql ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.scan_email_outbox_ysql FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.scan_email_outbox_ysql FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.scan_email_outbox_ysql FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.scan_email_outbox_ysql FROM service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.scan_email_outbox_ysql TO nox_app';
    EXECUTE 'DROP POLICY IF EXISTS nox_app_all ON public.scan_email_outbox_ysql';
    EXECUTE 'CREATE POLICY nox_app_all ON public.scan_email_outbox_ysql FOR ALL TO nox_app USING (true) WITH CHECK (true)';
  END IF;
END $do$;

-- 12. Claim calls the relay first; signature and return type unchanged --------

CREATE OR REPLACE FUNCTION public.claim_scan_email_outbox_ysql(
  p_limit integer DEFAULT 20,
  p_specific_id uuid DEFAULT NULL,
  p_lease_seconds integer DEFAULT 300,
  p_worker_id text DEFAULT 'scan-mailer'
) RETURNS SETOF public.scan_email_outbox_ysql LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.enqueue_pending_chapter_emails_ysql(p_limit);

  RETURN QUERY
  WITH candidates AS (
    SELECT id
    FROM public.scan_email_outbox_ysql
    WHERE (p_specific_id IS NULL AND status = 'PENDING'
      AND scheduled_at <= now() AND (lease_expires_at IS NULL OR lease_expires_at < now()))
       OR (p_specific_id IS NOT NULL AND id = p_specific_id AND status IN ('PENDING', 'PROCESSING'))
    ORDER BY CASE priority WHEN 'HIGH' THEN 0 WHEN 'NORMAL' THEN 1 ELSE 2 END,
      scheduled_at, created_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.scan_email_outbox_ysql o
  SET status = 'PROCESSING', attempts = o.attempts + 1,
      worker_id = p_worker_id,
      lease_expires_at = now() + make_interval(secs => GREATEST(30, p_lease_seconds))
  WHERE o.id IN (SELECT id FROM candidates)
  RETURNING o.*;
END;
$$;

-- Surface: PUBLIC never executes the definer functions. The app role gets the
-- drain/count/claim helpers only; requeue is a manual operator action, so it
-- goes to service_role (when present) and never to the app role. The owner
-- keeps EXECUTE.
REVOKE ALL ON FUNCTION public.enqueue_pending_chapter_emails_ysql(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.count_chapter_email_states_ysql() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.chapter_email_relay_health() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.requeue_chapter_email(uuid, text) FROM PUBLIC;
-- CREATE OR REPLACE keeps the previous ACL, and a historical function starts
-- with the PostgreSQL default (EXECUTE to PUBLIC). Re-assert it explicitly.
REVOKE ALL ON FUNCTION public.claim_scan_email_outbox_ysql(integer, uuid, integer, text) FROM PUBLIC;

DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.enqueue_pending_chapter_emails_ysql(integer) TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.count_chapter_email_states_ysql() TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.chapter_email_relay_health() TO nox_app';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.claim_scan_email_outbox_ysql(integer, uuid, integer, text) TO nox_app';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.requeue_chapter_email(uuid, text) TO service_role';
  END IF;
END $do$;

-- The internal e-mail state columns are protected by
-- guard_notification_email_state, not by column grants: nox_app holds
-- table-level UPDATE on notifications, so a column-level REVOKE would not
-- subtract from it and would only look protective.

-- 13. Dedicated relay owner (NOLOGIN, least privilege) ------------------------
-- The guard trusts this exact role identity, never a membership and never a
-- session GUC the app could forge. Only the functions below are re-owned by it,
-- so an unrelated SECURITY DEFINER (whatever its owner, privileges or
-- memberships) cannot change internal e-mail state.

DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'notification_email_relay') THEN
    CREATE ROLE notification_email_relay NOLOGIN NOINHERIT;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE EXCEPTION 'RELAY_OWNER_ROLE_REQUIRED' USING ERRCODE = '42501';
END $do$;

-- Fail-closed preconditions. A pre-existing role is never altered: unsafe
-- attributes, any member (someone who can SET ROLE to it) or any membership
-- (privileges the relay would inherit) abort the whole migration. The app
-- roles must not own notifications nor be able to assume the owner or relay.
DO $do$
DECLARE
  v_relay oid := 'notification_email_relay'::regrole;
  v_role pg_roles%ROWTYPE;
  v_owner_oid oid;
  v_owner_name text;
  v_app record;
BEGIN
  SELECT * INTO v_role FROM pg_roles WHERE oid = v_relay;
  IF v_role.rolcanlogin OR v_role.rolsuper OR v_role.rolbypassrls
     OR v_role.rolcreaterole OR v_role.rolcreatedb OR v_role.rolreplication THEN
    RAISE EXCEPTION 'RELAY_OWNER_ROLE_UNSAFE' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE roleid = v_relay) THEN
    RAISE EXCEPTION 'RELAY_OWNER_ROLE_HAS_MEMBERS' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = v_relay) THEN
    RAISE EXCEPTION 'RELAY_OWNER_ROLE_HAS_MEMBERSHIPS' USING ERRCODE = '42501';
  END IF;

  -- ALTER FUNCTION ... OWNER requires superuser when the role has no members
  -- (and this migration refuses to add one).
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'RELAY_OWNER_ALTER_REQUIRES_SUPERUSER' USING ERRCODE = '42501';
  END IF;

  SELECT c.relowner, r.rolname INTO v_owner_oid, v_owner_name
    FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
   WHERE c.oid = 'public.notifications'::regclass;

  FOR v_app IN
    SELECT oid, rolname, rolsuper FROM pg_roles
     WHERE rolname IN ('nox_app', 'anon', 'authenticated', 'service_role')
  LOOP
    IF v_app.rolsuper THEN
      RAISE EXCEPTION 'APP_ROLE_IS_SUPERUSER' USING ERRCODE = '42501';
    END IF;
    IF v_app.rolname = v_owner_name THEN
      RAISE EXCEPTION 'NOTIFICATION_TABLE_OWNED_BY_APP_ROLE' USING ERRCODE = '42501';
    END IF;
    IF pg_has_role(v_app.oid, v_relay, 'MEMBER')
       OR pg_has_role(v_app.oid, v_owner_oid, 'MEMBER') THEN
      RAISE EXCEPTION 'APP_ROLE_CAN_ASSUME_TRUSTED_ROLE' USING ERRCODE = '42501';
    END IF;
  END LOOP;
END $do$;

GRANT USAGE ON SCHEMA public TO notification_email_relay;
GRANT SELECT, UPDATE ON TABLE public.notifications TO notification_email_relay;
GRANT SELECT, UPDATE ON TABLE public.notification_email_relay_health TO notification_email_relay;
GRANT SELECT, INSERT ON TABLE public.scan_email_outbox_ysql TO notification_email_relay;

DO $do$ BEGIN
  IF to_regclass('auth.users') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE ON SCHEMA auth TO notification_email_relay';
    EXECUTE 'GRANT SELECT (id, email) ON TABLE auth.users TO notification_email_relay';
  END IF;
  IF to_regclass('public.members') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT (id) ON TABLE public.members TO notification_email_relay';
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'members' AND column_name = 'username') THEN
      EXECUTE 'GRANT SELECT (username) ON TABLE public.members TO notification_email_relay';
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'members' AND column_name = 'display_name') THEN
      EXECUTE 'GRANT SELECT (display_name) ON TABLE public.members TO notification_email_relay';
    END IF;
  END IF;
  IF to_regprocedure('public.notification_email_payload(public.notifications)') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.notification_email_payload(public.notifications) TO notification_email_relay';
  END IF;
  IF to_regprocedure('public.fn_html_escape(text)') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.fn_html_escape(text) TO notification_email_relay';
  END IF;
  EXECUTE 'DROP POLICY IF EXISTS notification_email_relay_all ON public.notifications';
  EXECUTE 'CREATE POLICY notification_email_relay_all ON public.notifications FOR ALL TO notification_email_relay USING (true) WITH CHECK (true)';
  EXECUTE 'DROP POLICY IF EXISTS notification_email_relay_all ON public.notification_email_relay_health';
  EXECUTE 'CREATE POLICY notification_email_relay_all ON public.notification_email_relay_health FOR ALL TO notification_email_relay USING (true) WITH CHECK (true)';
  EXECUTE 'DROP POLICY IF EXISTS notification_email_relay_all ON public.scan_email_outbox_ysql';
  EXECUTE 'CREATE POLICY notification_email_relay_all ON public.scan_email_outbox_ysql FOR ALL TO notification_email_relay USING (true) WITH CHECK (true)';
END $do$;

ALTER FUNCTION public.enqueue_pending_chapter_emails_ysql(integer) OWNER TO notification_email_relay;
ALTER FUNCTION public.requeue_chapter_email(uuid, text) OWNER TO notification_email_relay;
