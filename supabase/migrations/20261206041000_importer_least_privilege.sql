-- B-073: nox_importer (password stored on a third-party host) had full CRUD on auth/PII/token tables
-- it never uses: legacy auth (account/session/user/verification with password hashes), token tables
-- (mihon_tokens, staff_api_tokens: INSERT = mint a token) and outbound e-mail queues (phishing).
-- Importer writes reach notifications only through SECURITY DEFINER triggers.
DO $$
DECLARE t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_importer') THEN
    RETURN;
  END IF;
  FOREACH t IN ARRAY ARRAY['account', 'session', 'user', 'verification', 'editor_invites', 'mihon_tokens',
                           'staff_api_tokens', 'scan_email_outbox', 'scan_notification_preferences', 'notifications']
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM nox_importer', t);
    END IF;
  END LOOP;
END
$$;
