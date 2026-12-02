import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_EMAIL_MAX_ATTEMPTS,
  ACCOUNT_EMAIL_RETRY_SECONDS,
  accountEmailIdempotencyKey,
  buildAccountEmailNoticeHtml,
  buildAccountEmailNoticeText,
  escapeHtmlText,
  maskEmail,
  nextRetrySeconds
} from '../src/lib/server/account-email-outbox';

describe('account email notice content', () => {
  it('keeps only the first local-part character of the new address', () => {
    expect(maskEmail('someone@example.com')).toBe('s***@example.com');
    expect(maskEmail('no-at-sign')).toBe('***');
    expect(maskEmail('@example.com')).toBe('***');
  });

  it('escapes a hostile new address instead of rendering it', () => {
    const html = buildAccountEmailNoticeHtml(`"><script>alert(1)</script>@x`);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('never exceeds the column ceiling', () => {
    expect(buildAccountEmailNoticeHtml(`${'a'.repeat(400)}@${'b'.repeat(400)}`).length).toBeLessThanOrEqual(2048);
  });

  it('escapes every html-significant character', () => {
    expect(escapeHtmlText(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });

  it('builds a plain-text alternative with only the masked address', () => {
    const text = buildAccountEmailNoticeText(maskEmail('new@example.com'));
    expect(text).toContain('n***@example.com');
    expect(text).not.toContain('new@example.com');
    expect(text).not.toMatch(/<[^>]+>/);
    expect(text).toContain('redefina a senha imediatamente');
  });

  it('keeps the text part inside the column ceiling', () => {
    expect(buildAccountEmailNoticeText(`${'a'.repeat(400)}@${'b'.repeat(400)}`).length).toBeLessThanOrEqual(2048);
  });

  it('collapses newlines so the masked value cannot forge extra notice lines', () => {
    const text = buildAccountEmailNoticeText('x***@exa\nmple.com');
    expect(text).toContain('x***@exa mple.com');
    expect(text.split('\n')[0]).toContain('x***@exa mple.com');
  });
});

describe('retry policy', () => {
  it('backs off and then saturates', () => {
    expect([...ACCOUNT_EMAIL_RETRY_SECONDS]).toEqual([60, 300, 900, 3600]);
    expect(nextRetrySeconds(1)).toBe(60);
    expect(nextRetrySeconds(2)).toBe(300);
    expect(nextRetrySeconds(3)).toBe(900);
    expect(nextRetrySeconds(4)).toBe(3600);
    expect(nextRetrySeconds(5)).toBe(3600);
    expect(nextRetrySeconds(99)).toBe(3600);
  });

  it('always returns a positive delay, so a PENDING row never gets a NULL schedule', () => {
    for (const attempts of [0, 1, 2, 3, 4, 5, 6, 10 ** 6]) {
      const seconds = nextRetrySeconds(attempts);
      expect(Number.isFinite(seconds)).toBe(true);
      expect(seconds).toBeGreaterThan(0);
    }
  });

  it('caps attempts at five', () => {
    expect(ACCOUNT_EMAIL_MAX_ATTEMPTS).toBe(5);
  });

  it('derives a stable idempotency key from the account state fingerprint', () => {
    expect(accountEmailIdempotencyKey('user-1', 'fp')).toBe('user-1:fp');
  });
});
