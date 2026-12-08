import type { PageLoad } from './$types';
import { redirect } from '@sveltejs/kit';
import { hasLocalOfflineChapters } from '$lib/offline-storage';

export const load: PageLoad = async ({ parent, url }) => {
  const data = await parent();
  if (!data.user) {
    const isOfflineBrowser =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    const hasOfflineData =
      typeof window !== 'undefined' ? await hasLocalOfflineChapters() : false;

    if (!isOfflineBrowser && !hasOfflineData) {
      throw redirect(303, `/entrar?redirect=${encodeURIComponent(url.pathname)}`);
    }
  }
  return {
    metaTitle: 'Biblioteca de Downloads'
  };
};
