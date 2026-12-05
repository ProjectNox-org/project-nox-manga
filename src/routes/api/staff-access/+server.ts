import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import { staffRequest } from '$lib/server/staff';
import { isSiteAdminRole } from '$lib/role-labels';
export const GET = async ({ locals }) => {
  if (!isSiteAdminRole(locals.role)) error(403, 'Somente a liderança e a moderação');
  return json(await staffRequest(locals, 'members'), { headers: { 'Cache-Control': 'private, no-store' } });
};
export const POST = async ({ locals, request }) => {
  if (!isSiteAdminRole(locals.role)) error(403, 'Somente a liderança e a moderação');
  const input = z.object({ id: z.uuid() }).safeParse(await request.json().catch(() => null));
  if (!input.success) error(400, 'Selecione um membro válido da staff.');
  return json(await staffRequest(locals, 'authorize_staff', input.data.id));
};
