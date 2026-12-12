import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { createDeviceAuthRequest } from '$lib/server/mihon-auth';

const deviceSchema = z.object({
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  code_challenge_method: z.literal('S256').default('S256'),
  device_name: z.string().trim().min(1).max(60).optional(),
  client_kind: z.enum(['mihon_extension', 'komikku_extension', 'nox_app']).optional(),
  scopes: z.array(z.string()).max(10).optional()
});

const deviceRateBucket = new Map<string, number[]>();

function allowDeviceAuthRequest(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const list = (deviceRateBucket.get(ip) || []).filter((t) => t > cutoff);
  if (list.length >= 12) return false;
  list.push(now);
  deviceRateBucket.set(ip, list);
  if (deviceRateBucket.size > 2000) {
    const first = deviceRateBucket.keys().next().value;
    if (first) deviceRateBucket.delete(first);
  }
  return true;
}

export const POST = async ({ request, url, platform, getClientAddress }: any) => {
  const ip =
    request.headers.get('cf-connecting-ip')?.split(',')[0]?.trim() ||
    getClientAddress?.() ||
    'unknown';

  if (!allowDeviceAuthRequest(ip)) {
    return json(
      { error: 'Muitas solicitações de autorização. Aguarde um minuto.' },
      {
        status: 429,
        headers: { 'Retry-After': '60', 'Cache-Control': 'private, no-store' }
      }
    );
  }

  let body;
  try {
    body = deviceSchema.parse(await request.json());
  } catch {
    return json(
      { error: 'Parâmetros PKCE de autorização inválidos.' },
      { status: 400, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  try {
    const origin = (platform?.env?.PUBLIC_SITE_URL || '').replace(/\/+$/, '') || url.origin;
    const payload = await createDeviceAuthRequest(
      {
        codeChallenge: body.code_challenge,
        deviceName: body.device_name,
        clientKind: body.client_kind,
        scopes: body.scopes,
        origin
      },
      platform?.env
    );
    return json(payload, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return json(
      { error: 'Não foi possível iniciar a autorização do dispositivo.' },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }
};
