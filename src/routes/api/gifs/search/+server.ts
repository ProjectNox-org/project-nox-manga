import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export interface SafeGifItem {
  id: string;
  title: string;
  previewUrl: string;
  gifUrl: string;
  width: number;
  height: number;
  provider: 'klipy' | 'giphy';
}

function readEnvKey(platform: any, name: string): string {
  const fromPlatform = platform?.env?.[name];
  if (typeof fromPlatform === 'string' && fromPlatform.trim()) {
    return fromPlatform.trim();
  }
  const fromProcess = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  if (typeof fromProcess === 'string' && fromProcess.trim()) {
    return fromProcess.trim();
  }
  return '';
}

function toSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:') {
      parsed.protocol = 'https:';
    }
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function fetchKlipyGifs(apiKey: string, query: string, limit: number): Promise<SafeGifItem[] | null> {
  const endpoint = query
    ? `https://api.klipy.com/api/v1/${encodeURIComponent(apiKey)}/gifs/search`
    : `https://api.klipy.com/api/v1/${encodeURIComponent(apiKey)}/gifs/trending`;

  const url = new URL(endpoint);
  url.searchParams.set('per_page', String(limit));
  url.searchParams.set('customer_id', 'project-nox');
  url.searchParams.set('locale', 'pt_BR');
  if (query) {
    url.searchParams.set('q', query);
  }

  const res = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) return null;

  const payload: any = await res.json().catch(() => null);
  const rawList: any[] =
    (Array.isArray(payload?.data?.data) && payload.data.data) ||
    (Array.isArray(payload?.data) && payload.data) ||
    [];

  const items: SafeGifItem[] = [];
  for (const row of rawList) {
    const fileSet = row?.file || row?.media || {};
    const smGif = fileSet?.sm?.gif || fileSet?.xs?.gif || fileSet?.md?.gif;
    const mdGif = fileSet?.md?.gif || fileSet?.hd?.gif || fileSet?.sm?.gif;
    const previewUrl = toSafeHttpsUrl(smGif?.url || fileSet?.sm?.webp?.url || mdGif?.url);
    const gifUrl = toSafeHttpsUrl(mdGif?.url || smGif?.url);
    if (!previewUrl || !gifUrl) continue;

    items.push({
      id: String(row?.id || row?.slug || items.length),
      title: typeof row?.title === 'string' && row.title.trim() ? row.title.trim() : 'GIF',
      previewUrl,
      gifUrl,
      width: Number(mdGif?.width || smGif?.width || 240) || 240,
      height: Number(mdGif?.height || smGif?.height || 180) || 180,
      provider: 'klipy'
    });
  }

  return items;
}

async function fetchGiphyGifs(apiKey: string, query: string, limit: number): Promise<SafeGifItem[] | null> {
  const endpoint = query
    ? 'https://api.giphy.com/v1/gifs/search'
    : 'https://api.giphy.com/v1/gifs/trending';

  const url = new URL(endpoint);
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('rating', 'pg-13');
  url.searchParams.set('lang', 'pt');
  if (query) {
    url.searchParams.set('q', query);
  }

  const res = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) return null;

  const payload: any = await res.json().catch(() => null);
  const rawList: any[] = Array.isArray(payload?.data) ? payload.data : [];

  const items: SafeGifItem[] = [];
  for (const row of rawList) {
    const imgs = row?.images || {};
    const previewImg = imgs.fixed_width_small || imgs.fixed_width || imgs.downsized;
    const gifImg = imgs.fixed_width || imgs.downsized_medium || imgs.downsized || imgs.original;
    const previewUrl = toSafeHttpsUrl(previewImg?.url);
    const gifUrl = toSafeHttpsUrl(gifImg?.url);
    if (!previewUrl || !gifUrl) continue;

    items.push({
      id: String(row?.id || items.length),
      title: typeof row?.title === 'string' && row.title.trim() ? row.title.trim() : 'GIF',
      previewUrl,
      gifUrl,
      width: Number(gifImg?.width || previewImg?.width || 240) || 240,
      height: Number(gifImg?.height || previewImg?.height || 180) || 180,
      provider: 'giphy'
    });
  }

  return items;
}

export const GET: RequestHandler = async ({ url, platform }: any) => {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const category = (url.searchParams.get('category') || '').trim().slice(0, 40);
  const searchQuery = q || (category && category !== 'popular' ? category : '');
  const rawLimit = Number(url.searchParams.get('limit') || 18);
  const limit = Number.isFinite(rawLimit) ? Math.min(30, Math.max(1, Math.trunc(rawLimit))) : 18;

  const klipyKey = readEnvKey(platform, 'KLIPY_API_KEY');
  const giphyKey = readEnvKey(platform, 'GIPHY_API_KEY');

  if (!klipyKey && !giphyKey) {
    return json(
      {
        ok: true,
        available: false,
        reason: 'provider_not_configured',
        provider: null,
        items: []
      },
      { headers: { 'Cache-Control': 'public, max-age=60' } }
    );
  }

  let lastProvider: 'klipy' | 'giphy' | null = null;

  if (klipyKey) {
    lastProvider = 'klipy';
    try {
      const items = await fetchKlipyGifs(klipyKey, searchQuery, limit);
      if (items !== null) {
        return json(
          {
            ok: true,
            available: true,
            reason: null,
            provider: 'klipy',
            items
          },
          { headers: { 'Cache-Control': 'public, max-age=30' } }
        );
      }
    } catch {
      // Fallback to Giphy if configured, otherwise report provider_unavailable cleanly
    }
  }

  if (giphyKey) {
    lastProvider = 'giphy';
    try {
      const items = await fetchGiphyGifs(giphyKey, searchQuery, limit);
      if (items !== null) {
        return json(
          {
            ok: true,
            available: true,
            reason: null,
            provider: 'giphy',
            items
          },
          { headers: { 'Cache-Control': 'public, max-age=30' } }
        );
      }
    } catch {
      // Handled gracefully below
    }
  }

  return json(
    {
      ok: true,
      available: false,
      reason: 'provider_unavailable',
      provider: lastProvider,
      items: []
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
};
