import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { exchangeDeviceCodeForTokens } from '$lib/server/mihon-auth';

const tokenSchema = z.object({
  grant_type: z.literal('urn:ietf:params:oauth:grant-type:device_code').default('urn:ietf:params:oauth:grant-type:device_code'),
  device_code: z.string().min(16).max(200),
  code_verifier: z.string().min(43).max(128)
});

export const POST = async ({ request, platform }: any) => {
  let body;
  try {
    body = tokenSchema.parse(await request.json());
  } catch {
    return json(
      { error: 'invalid_request', message: 'Parâmetros de troca de código inválidos.' },
      { status: 400, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  const res = await exchangeDeviceCodeForTokens(
    {
      deviceCode: body.device_code,
      codeVerifier: body.code_verifier
    },
    platform?.env
  );

  if (!res.ok) {
    return json(
      { error: res.error_code, message: res.error },
      { status: res.status, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  return json(res, { headers: { 'Cache-Control': 'private, no-store' } });
};
