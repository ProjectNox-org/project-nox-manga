import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LEGAL_LAST_UPDATED, PRIVACY_VERSION, TERMS_VERSION, needsTermsReacceptance } from '../src/lib/legal';

describe('Legal compliance, Terms of Use, Privacy Policy & signup UX contracts', () => {
  it('defines deterministic versioning and does not require routine login re-acceptance when current', () => {
    expect(TERMS_VERSION).toBe('2026-12-07');
    expect(PRIVACY_VERSION).toBe('2026-12-07');
    expect(LEGAL_LAST_UPDATED).toContain('2026');
    expect(needsTermsReacceptance('2026-12-07')).toBe(false);
    expect(needsTermsReacceptance('2025-01-01')).toBe(true);
    expect(needsTermsReacceptance(null)).toBe(true);
  });

  it('publishes /termos and updated /privacidade transparently without fabricating a corporate entity', () => {
    const termos = readFileSync('src/routes/termos/+page.svelte', 'utf8');
    const privacidade = readFileSync('src/routes/privacidade/+page.svelte', 'utf8');
    const hooks = readFileSync('src/hooks.server.ts', 'utf8');
    const layout = readFileSync('src/routes/+layout.svelte', 'utf8');

    expect(termos).toContain('Termos de Uso');
    expect(termos).toContain(TERMS_VERSION);
    expect(termos).toContain('revisão jurídica');
    expect(privacidade).toContain('Política de Privacidade');
    expect(privacidade).toContain('LGPD');
    expect(privacidade).toContain('Brevo');
    expect(privacidade).toContain('Resend');
    expect(privacidade).toContain('SendPulse');
    expect(privacidade).toContain('Mailjet');
    const privNorm = privacidade.replace(/\s+/g, ' ');
    expect(privNorm).toContain('Não enviamos marketing');
    expect(hooks).toContain('/^\\/termos\\/?$/');
    expect(layout).toContain('href="/termos"');
    expect(layout).toContain('href="/privacidade"');
  });

  it('renders unchecked mandatory Terms checkbox, Privacy link and email transparency on signup/login UI', () => {
    const authSvelte = readFileSync('src/routes/[auth=auth]/+page.svelte', 'utf8');
    expect(authSvelte).toContain('let acceptTerms = $state(false);');
    expect(authSvelte).toContain('name="acceptTerms"');
    expect(authSvelte).toContain('href="/termos"');
    expect(authSvelte).toContain('href="/privacidade"');
    expect(authSvelte).toContain('Não enviamos marketing.');
    // Unchecked by default (must never pre-set acceptTerms = true)
    expect(authSvelte).not.toContain('acceptTerms = $state(true)');
  });
});
