import { describe, expect, it } from 'vitest';
import { handle } from '../src/hooks.server';

const BASE_ENV = { HYPERDRIVE: { connectionString: 'postgresql://qa:qa@127.0.0.1:1/qa' } };

function makeWebhookEvent(
  pathname: string,
  options: { origin?: string; cookies?: Array<[string, string]> } = {}
) {
  const jar = new Map<string, string>(options.cookies || []);
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.origin !== undefined) {
    headers.set('origin', options.origin);
  }
  const url = `https://nox.invalid${pathname}`;
  return {
    url: new URL(url),
    request: new Request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ event: 'delivered', message_id: 'probe-1' })
    }),
    platform: { env: BASE_ENV, ctx: { waitUntil() {} }, context: { waitUntil() {} }, caches: {} },
    locals: {} as any,
    params: {},
    route: { id: pathname },
    isDataRequest: false,
    setHeaders: () => {},
    cookies: {
      getAll: () => Array.from(jar, ([name, value]) => ({ name, value })),
      get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
      set: (name: string, value: string) => jar.set(name, value),
      delete: (name: string) => jar.delete(name)
    }
  } as any;
}

const ok = () => new Response('ok', { status: 200, headers: { 'content-type': 'application/json' } });

describe('email webhook Origin guard', () => {
  it.each(['brevo', 'sendpulse', 'mailjet', 'resend'])(
    'allows cookie-less POST to /api/webhooks/email/%s without Origin header',
    async (provider) => {
      const event = makeWebhookEvent(`/api/webhooks/email/${provider}`);
      let reached = false;
      const res = await handle({
        event,
        resolve: async () => {
          reached = true;
          return ok();
        }
      });
      expect(reached).toBe(true);
      expect(res.status).toBe(200);
    }
  );

  it('rejects cross-origin POST to /api/webhooks/email/brevo with 403', async () => {
    const event = makeWebhookEvent('/api/webhooks/email/brevo', {
      origin: 'https://evil.example'
    });
    let reached = false;
    await expect(
      handle({
        event,
        resolve: async () => {
          reached = true;
          return ok();
        }
      })
    ).rejects.toMatchObject({ status: 403, body: { message: 'Origem inválida' } });
    expect(reached).toBe(false);
  });

  it('rejects POST to /api/webhooks/email/brevo without Origin when session cookie is present', async () => {
    const event = makeWebhookEvent('/api/webhooks/email/brevo', {
      cookies: [['nox-auth-token', 'forged-or-browser-session-cookie']]
    });
    let reached = false;
    await expect(
      handle({
        event,
        resolve: async () => {
          reached = true;
          return ok();
        }
      })
    ).rejects.toMatchObject({ status: 403, body: { message: 'Origem inválida' } });
    expect(reached).toBe(false);
  });

  it('rejects POST to unknown provider /api/webhooks/email/other without Origin', async () => {
    const event = makeWebhookEvent('/api/webhooks/email/other');
    let reached = false;
    await expect(
      handle({
        event,
        resolve: async () => {
          reached = true;
          return ok();
        }
      })
    ).rejects.toMatchObject({ status: 403, body: { message: 'Origem inválida' } });
    expect(reached).toBe(false);
  });
});
