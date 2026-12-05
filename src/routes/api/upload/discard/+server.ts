import { json, error as kitError } from '@sveltejs/kit';
import { editor } from '$lib/server/db';
import { discardUnreferencedMedia } from '$lib/server/media-discard';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// B-084: chapter pages uploaded in an editor visit that the staff member gave up on (removed before saving or left
// without saving). Only the caller's own staff_chapter media from the last 24 h that nothing references is deleted.
export const POST = async ({ request, locals, platform }: any) => {
  if (!locals.user) throw kitError(401, 'Entre em uma conta confirmada para continuar.');
  editor(locals);
  let ids: unknown;
  try {
    ids = JSON.parse(await request.text()).ids; // text body so navigator.sendBeacon works on page close
  } catch {
    throw kitError(400, 'Corpo inválido.');
  }
  if (!Array.isArray(ids) || ids.length > 300 || !ids.every((id) => typeof id === 'string' && UUID.test(id))) {
    throw kitError(400, 'Lista de mídias inválida.');
  }
  let discarded = 0;
  for (const id of new Set(ids as string[])) {
    if (await discardUnreferencedMedia(id, { purpose: 'staff_chapter', createdBy: locals.user.id, maxAgeHours: 24 }, platform?.env)) discarded++;
  }
  return json({ discarded });
};
