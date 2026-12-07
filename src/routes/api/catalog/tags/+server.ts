import { json } from '@sveltejs/kit';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { fetchTagsFromPostgres } from '$lib/server/postgres';

/**
 * The catalogue's filter list is deliberately loaded outside the SSR document.
 * Public normal tags are shared-cached by Cloudflare; adult-inclusive tags
 * require explicit opt-in and server-verified adult age status and are never shared-cached.
 */
export const GET = async ({ url, locals, cookies, platform, setHeaders }: any) => {
  const rawAdult = url?.searchParams?.get('adult') || url?.searchParams?.get('incluir_adulto') || '';
  const adultRequested = rawAdult === '1' || rawAdult.toLowerCase() === 'true';

  if (adultRequested) {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, platform?.env);
    const includeAdult = isAdultAccessAuthorized(ageStatus);
    const tags = includeAdult
      ? await fetchTagsFromPostgres(platform?.env, true)
      : await fetchTagsFromPostgres(platform?.env);

    setHeaders({
      'cache-control': 'private, no-store, no-cache, must-revalidate',
      vary: 'Cookie, Authorization'
    });
    return json({ tags });
  }

  const tags = await fetchTagsFromPostgres(platform?.env);
  setHeaders({
    'cache-control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=600'
  });
  return json({ tags });
};
