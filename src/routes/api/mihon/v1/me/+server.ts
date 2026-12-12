import { json } from '@sveltejs/kit';
import { verifyMihonAuth, matchesETag } from '$lib/server/mihon';
import { getMihonProfilePayload } from '$lib/server/mihon-v1';

export const GET = async ({ request, url, platform }: any) => {
  const auth = await verifyMihonAuth(request, platform?.env);
  if (!auth.authenticated || !auth.user) {
    return json(
      { error: auth.error || 'Token inválido ou ausente.' },
      { status: 401, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  const origin = (platform?.env?.PUBLIC_SITE_URL || '').replace(/\/+$/, '') || url.origin;
  const payload = await getMihonProfilePayload(auth, origin, platform?.env);
  if (!payload) {
    return json(
      { error: 'Perfil não encontrado.' },
      { status: 404, headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  const etagSig = `${payload.user.id}:${payload.progression.xp}:${payload.progression.season_xp}:${payload.ranking.position ?? 'x'}:${payload.achievements.unlocked_count}:${payload.user.avatar_url || ''}:${payload.user.banner_url || ''}:${payload.user.equipped_title || ''}:${payload.user.avatar_frame?.id || ''}:${payload.preferences.age_status}:${payload.preferences.blur_nsfw ? 1 : 0}:${payload.capabilities.xp_eligible ? 1 : 0}:${payload.xp_limits.hourly_used}:${payload.xp_limits.daily_used}:${payload.xp_limits.cooldown_remaining_seconds > 0 ? 1 : 0}`;
  let hash = 0;
  for (let i = 0; i < etagSig.length; i++) {
    hash = ((hash << 5) - hash + etagSig.charCodeAt(i)) | 0;
  }
  const etag = `"me-${payload.user.id}-${(hash >>> 0).toString(36)}"`;

  if (matchesETag(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'private, max-age=30, must-revalidate',
        Vary: 'Authorization'
      }
    });
  }

  return json(payload, {
    headers: {
      ETag: etag,
      'Cache-Control': 'private, max-age=30, must-revalidate',
      Vary: 'Authorization'
    }
  });
};
