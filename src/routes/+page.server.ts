import { loadHomePage } from '$lib/server/home-loader';

export const load = async (event: any) => {
  return loadHomePage(event, 'NORMAL');
};
