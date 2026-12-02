import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: { BREVO_API_KEY: 'test-key' } }));

import { queryBrevoEvents, sendBrevoEmail } from '../src/lib/server/brevo';

const PII = 'leak-target@example.com';

function logs() {
  const lines = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
    .flat()
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ');
  info.mockClear();
  warn.mockClear();
  error.mockClear();
  return lines;
}

let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  info = vi.spyOn(console, 'log').mockImplementation(() => {});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('sendBrevoEmail never exposes provider detail or PII', () => {
  it('redacts the provider message on 429', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ message: `Rate limit for ${PII}` }), { status: 429, headers: { 'retry-after': '30' } }))
    );

    const result = await sendBrevoEmail({ toEmail: PII, subject: 's', htmlContent: 'h' });

    expect(result).toMatchObject({ success: false, status: 429, isRateLimit: true, retryAfterSeconds: 30 });
    expect(JSON.stringify(result)).not.toContain(PII);
    expect(logs()).not.toContain(PII);
  });

  it('redacts the provider message on a permanent failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ code: 'invalid_parameter', message: `Invalid email ${PII}` }), { status: 400 }))
    );

    const result = await sendBrevoEmail({ toEmail: PII, subject: 's', htmlContent: 'h' });

    expect(result).toMatchObject({ success: false, status: 400, isPermanentFailure: true });
    expect(result.error).toContain('400');
    expect(JSON.stringify(result)).not.toContain(PII);
    expect(logs()).not.toContain(PII);
  });

  it('redacts a transport exception whose text carries the request URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`request to https://api.brevo.com/v3/smtp/email?email=${PII} failed`);
      })
    );

    const result = await sendBrevoEmail({ toEmail: PII, subject: 's', htmlContent: 'h' });

    expect(result).toMatchObject({ success: false, status: 500 });
    expect(JSON.stringify(result)).not.toContain(PII);
    expect(logs()).not.toContain(PII);
  });

  it('redacts the exception text when querying events by address', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`getaddrinfo ENOTFOUND api.brevo.com?email=${PII}`);
      })
    );

    const events = await queryBrevoEvents({ email: PII });

    expect(events).toEqual([]);
    expect(logs()).not.toContain(PII);
  });
});
