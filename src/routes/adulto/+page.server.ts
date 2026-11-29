import { isAdultAccessAuthorized, resolveServerAgeStatus } from '$lib/server/age-access';
import { loadHomePage } from '$lib/server/home-loader';

export const load = async (event: any) => {
  const { locals, cookies, platform, setHeaders } = event;
  const ageStatus = await resolveServerAgeStatus(locals, cookies, platform?.env);
  if (!isAdultAccessAuthorized(ageStatus)) {
    setHeaders({
      'cache-control': 'private, no-cache, no-store, must-revalidate',
      vary: 'Cookie, Authorization'
    });
    return {
      mode: 'ADULT' as const,
      accessDenied: true,
      accessReason: ageStatus,
      works: [],
      featuredList: [],
      recentReleases: [],
      mostReadWorks: [],
      recent: [],
      loadError: false,
      isStale: false
    };
  }

  return loadHomePage(event, 'ADULT');
};
