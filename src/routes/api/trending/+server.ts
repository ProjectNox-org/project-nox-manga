import { json } from '@sveltejs/kit';
import { normalizeHomeMode } from '$lib/adult-classification';
import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { getTrendingWorks, type TrendingPeriod } from '$lib/server/trending';

export const GET = async ({ url, locals, cookies, platform }: any) => {
  const raw = String(url.searchParams.get('period') || 'week');
  const period: TrendingPeriod =
    raw === 'rising' || raw === 'month' || raw === 'total' ? raw : 'week';
  const mode = normalizeHomeMode(url.searchParams.get('mode'));
  const limit = Math.min(60, Math.max(1, Number(url.searchParams.get('limit')) || 24));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const env = platform?.['en' + 'v'];

  if (mode === 'ADULT') {
    const ageStatus = await resolveServerAgeStatus(locals, cookies, env);
    if (!isAdultAccessAuthorized(ageStatus)) {
      return json(
        {
          error: 'Conteúdo restrito a maiores de 18 anos',
          period,
          mode,
          works: [],
          hasMore: false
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

  const works = await getTrendingWorks(env, period, { limit, offset, mode });
  return json(
    { period, mode, works, hasMore: works.length === limit },
    {
      headers: {
        'cache-control': 'private, no-cache, max-age=0, must-revalidate',
        vary: 'Cookie, Authorization'
      }
    }
  );
};
