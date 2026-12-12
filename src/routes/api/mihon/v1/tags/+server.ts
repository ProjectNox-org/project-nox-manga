import { json } from '@sveltejs/kit';
import { verifyMihonAuth } from '$lib/server/mihon';
import { fetchTagsFromPostgres } from '$lib/server/postgres';
import { isAdultTag } from '$lib/adult-classification';

export const GET = async ({ request, url, platform }: any) => {
  const mode = (url.searchParams.get('mode') || 'NORMAL').trim().toUpperCase();
  const wantsAdult = mode === 'ADULT' || mode === 'ALL';

  let includeAdult = false;
  if (wantsAdult) {
    const auth = await verifyMihonAuth(request, platform?.env);
    if (!auth.authenticated || auth.ageStatus !== 'ADULT') {
      return json(
        { error: 'Conteúdo adulto (+18) requer conta autenticada e maior de idade.', tags: [] },
        {
          status: 403,
          headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
        }
      );
    }
    includeAdult = true;
  }

  let tags = await fetchTagsFromPostgres(platform?.env, includeAdult);
  if (!includeAdult) {
    tags = tags.filter((t) => !isAdultTag(t));
  } else if (mode === 'ADULT') {
    // Keep adult tags + general genres used in adult works
    tags = tags.filter((t) => Boolean(t?.slug));
  }

  return json(
    {
      ok: true,
      mode: includeAdult ? mode : 'NORMAL',
      tags: tags.map((t) => ({
        id: t.id,
        name: t.name,
        slug: t.slug,
        kind: t.kind
      }))
    },
    {
      headers: includeAdult
        ? { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
        : { 'Cache-Control': 'public, max-age=300, s-maxage=600, stale-while-revalidate=600' }
    }
  );
};
