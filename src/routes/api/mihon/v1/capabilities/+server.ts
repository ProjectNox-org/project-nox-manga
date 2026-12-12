import { json } from '@sveltejs/kit';

export const GET = async ({ url }: any) => {
  return json(
    {
      ok: true,
      api_version: 'v1',
      site: 'Project Nox',
      site_url: url.origin,
      auth: {
        device_pkce: true,
        refresh_rotation: true,
        manual_token: true
      },
      features: {
        catalog_modes: ['NORMAL', 'ADULT', 'ALL'],
        releases_timeline: true,
        dynamic_tags: true,
        profile_cosmetics: true,
        ranking: true,
        achievements: true,
        progress_sync: true,
        library_sync: true,
        history_sync: true,
        device_sessions: true,
        xp_for_mihon_extension: false,
        xp_for_validated_sessions: true
      },
      xp_policy: {
        mihon_extension_eligible: false,
        reason: 'A API de extensões do Mihon não distingue leitura real de preload, download ou marcação manual.'
      }
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=300, s-maxage=300'
      }
    }
  );
};
