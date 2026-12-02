import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { BREVO_API_KEY: 'test-key' } }));

import { sendBrevoEmail } from '../src/lib/server/brevo';

function capturePayload() {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
    return new Response(JSON.stringify({ messageId: 'msg-1' }), { status: 201 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return () => JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sendBrevoEmail optional textContent', () => {
  it('sends the plain-text body verbatim, without HTML escaping', async () => {
    const payloadOf = capturePayload();
    const textContent = 'Olá, Awerkori!\n\nLink: https://projectnox.org/a?x=1&y=2 <fim> "aspas"';

    await sendBrevoEmail({
      toEmail: 'reader@example.com',
      subject: 'Assunto',
      htmlContent: '<p>Olá</p>',
      textContent
    });

    const payload = payloadOf();
    expect(payload.textContent).toBe(textContent);
    expect(payload.htmlContent).toBe('<p>Olá</p>');
    expect(payload.subject).toBe('Assunto');
    expect(payload.to).toEqual([{ email: 'reader@example.com', name: 'reader@example.com' }]);
  });

  it('omits textContent when absent or blank, preserving existing callers', async () => {
    for (const extra of [{}, { textContent: '' }, { textContent: '   ' }]) {
      const payloadOf = capturePayload();
      await sendBrevoEmail({ toEmail: 'reader@example.com', subject: 's', htmlContent: 'h', ...extra });
      expect('textContent' in payloadOf()).toBe(false);
    }
  });
});
