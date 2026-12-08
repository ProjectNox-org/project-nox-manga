import { error, redirect } from '@sveltejs/kit';
import { resolveChapterIdByWorkAndSlug } from '$lib/server/reader-editorial';
import { _loadReaderByChapterId } from '../../[id]/+page.server';
import { isSiteStaffRole } from '$lib/role-labels';

export const load = async ({ locals, params, url, cookies, setHeaders, platform, request }: any) => {
  const isStaff = isSiteStaffRole(locals.role);
  const isPreviewRequested = url.searchParams.get('preview') === '1' || url.searchParams.get('preview') === 'true';
  const canAccessUnpublished = isStaff && isPreviewRequested;

  const resolved = await resolveChapterIdByWorkAndSlug(
    params.workSlug,
    params.chapterSlug,
    canAccessUnpublished,
    platform?.env
  );
  if (!resolved) {
    error(404, 'Capítulo indisponível');
  }

  if (params.chapterSlug.toLowerCase() !== resolved.canonicalSlug) {
    const qs = url.searchParams.toString();
    redirect(308, `/ler/${encodeURIComponent(resolved.workSlug)}/${encodeURIComponent(resolved.canonicalSlug)}${qs ? `?${qs}` : ''}`);
  }

  return _loadReaderByChapterId({ locals, url, cookies, setHeaders, platform, request }, resolved.chapterId, true);
};
