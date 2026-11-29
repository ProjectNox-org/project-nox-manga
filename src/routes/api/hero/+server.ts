import { json } from '@sveltejs/kit';
import { normalizeHomeMode } from '$lib/adult-classification';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { currentSlot, nextSlotAt, getHeroDiscovery, withFreshViews } from '$lib/server/hero-discovery';

export const GET = async ({ url, locals, cookies, platform }: any) => {
  const mode = normalizeHomeMode(url.searchParams.get('mode'));
  const env = platform?.['en' + 'v'];

  if (mode === 'ADULT') {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, env);
    if (!isAdultAccessAuthorized(ageStatus)) {
      return json(
        {
          error: 'Conteúdo restrito a maiores de 18 anos',
          slot: currentSlot(),
          expires_at: nextSlotAt(),
          mode,
          adultAllowed: false,
          works: []
        },
        {
          status: 403,
          headers: {
            'cache-control': 'private, no-store, no-cache, must-revalidate',
            vary: 'Cookie, Authorization'
          }
        }
      );
    }
  }

  try {
    const works = await withFreshViews(await getHeroDiscovery(env, { mode }), env);
    return json(
      { slot: currentSlot(), expires_at: nextSlotAt(), mode, adultAllowed: mode === 'ADULT', works },
      {
        headers: {
          'cache-control': 'private, no-cache, max-age=0, must-revalidate',
          vary: 'Cookie, Authorization'
        }
      }
    );
  } catch (error: any) {
    console.warn('[HERO_API_ERROR]', mode, error?.message || error);
    return json(
      { slot: currentSlot(), expires_at: nextSlotAt(), mode, adultAllowed: mode === 'ADULT', works: [] },
      {
        status: 503,
        headers: {
          'cache-control': 'private, no-store',
          vary: 'Cookie, Authorization'
        }
      }
    );
  }
};
