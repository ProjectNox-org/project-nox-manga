-- B-073: nox_importer (password stored on a third-party host) had full CRUD on auth/PII/token tables
-- it never uses: legacy auth (account/session/user/verification with password hashes), token tables
-- (mihon_tokens, staff_api_tokens: INSERT = mint a token) and outbound e-mail queues (phishing).
-- Importer writes reach notifications only through SECURITY DEFINER triggers.
REVOKE ALL ON public.account, public.session, public."user", public.verification,
  public.editor_invites, public.mihon_tokens, public.staff_api_tokens,
  public.scan_email_outbox, public.scan_notification_preferences, public.notifications
FROM nox_importer;
