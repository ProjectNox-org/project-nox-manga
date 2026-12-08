import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export interface SafeGifItem {
  id: string;
  title: string;
  previewUrl: string;
  gifUrl: string;
  width: number;
  height: number;
  provider: 'klipy' | 'giphy' | 'otakugifs' | 'wikimedia' | 'curated';
}

const OTAKU_REACTIONS = new Set([
  'airkiss', 'angrystare', 'bite', 'bleh', 'blush', 'brofist', 'celebrate',
  'cheers', 'clap', 'confused', 'cool', 'cry', 'cuddle', 'dance', 'drool',
  'evillaugh', 'facepalm', 'handhold', 'happy', 'headbang', 'hug', 'huh',
  'kiss', 'laugh', 'lick', 'love', 'mad', 'nervous', 'no', 'nom',
  'nosebleed', 'nuzzle', 'nyah', 'pat', 'peek', 'pinch', 'poke', 'pout',
  'punch', 'roll', 'run', 'sad', 'scared', 'shout', 'shrug', 'shy', 'sigh',
  'sing', 'sip', 'slap', 'sleep', 'slowclap', 'smack', 'smile', 'smug',
  'sneeze', 'sorry', 'stare', 'stop', 'surprised', 'sweat', 'thumbsup',
  'tickle', 'tired', 'wave', 'wink', 'woah', 'yawn', 'yay', 'yes'
]);

const CATEGORY_TO_OTAKU: Record<string, string[]> = {
  popular: ['happy', 'laugh', 'thumbsup', 'dance', 'cheers', 'wink'],
  anime: ['cool', 'yay', 'wave', 'smug', 'blush', 'celebrate'],
  risos: ['laugh', 'evillaugh', 'smile', 'happy', 'wink', 'nyah'],
  chocado: ['surprised', 'woah', 'confused', 'scared', 'nosebleed', 'facepalm'],
  feliz: ['happy', 'yay', 'celebrate', 'smile', 'dance', 'cheers'],
  triste: ['sad', 'cry', 'sigh', 'sorry', 'tired', 'pout'],
  bravo: ['mad', 'angrystare', 'punch', 'slap', 'shout', 'pout'],
  aplausos: ['clap', 'slowclap', 'thumbsup', 'cheers', 'celebrate', 'brofist']
};

const KEYWORD_TO_OTAKU: Array<[RegExp, string[]]> = [
  [/ris|haha|kkk|lol|lmao|humor|engrac|funny|laugh|rir/, ['laugh', 'evillaugh', 'smile', 'happy']],
  [/feliz|alegr|happy|yay|comemor|festa|party|celebrat/, ['happy', 'celebrate', 'yay', 'dance']],
  [/triste|chor|sad|cry|depress|pena|desculp|sorry/, ['sad', 'cry', 'sigh', 'sorry']],
  [/brav|raiv|odio|puto|ira|angry|mad|soco|punch|tapa/, ['mad', 'angrystare', 'shout', 'punch']],
  [/choc|surpres|wow|woah|eita|omg|espant|shock|confus/, ['surprised', 'woah', 'confused', 'scared']],
  [/aplaus|palm|parabens|clap|brind|cheers|top|joia|nice|cool/, ['clap', 'slowclap', 'thumbsup', 'cheers']],
  [/amor|corac|beij|abrac|love|hug|kiss|fofo|cute|kawaii/, ['love', 'hug', 'kiss', 'blush']],
  [/danc|dance|music|som|headbang/, ['dance', 'headbang', 'yay', 'sing']],
  [/anime|otaku|manga|neko|nyah|smug/, ['nyah', 'cool', 'smug', 'blush', 'wave']],
  [/oi|ola|tchau|bye|hello|hi|wave|piscar/, ['wave', 'wink', 'smile']],
  [/sono|dorm|cansad|sleep|tired|yawn|bocej/, ['sleep', 'tired', 'yawn']],
  [/vergonh|timid|shy|blush|escond/, ['blush', 'shy', 'peek']],
  [/nao|no|pare|stop|facepalm|aff/, ['no', 'stop', 'facepalm', 'shrug']],
  [/sim|yes|ok|concordo/, ['yes', 'thumbsup', 'smile']]
];

const CURATED_FALLBACK_CATALOG: Array<SafeGifItem & { tags: string[] }> = [
  {
    id: 'curated-happy',
    title: 'Feliz / Anime Happy',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/happy/Tkyfzl77pR.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/happy/Tkyfzl77pR.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'feliz', 'anime', 'happy', 'alegre']
  },
  {
    id: 'curated-laugh',
    title: 'Risos / Anime Laugh',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/laugh/5b4eb59d4f20abc8.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/laugh/5b4eb59d4f20abc8.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'risos', 'anime', 'laugh', 'haha']
  },
  {
    id: 'curated-surprised',
    title: 'Chocado / Surpreso',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/surprised/958ecfadf5220a9d.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/surprised/958ecfadf5220a9d.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'chocado', 'anime', 'surprised', 'wow']
  },
  {
    id: 'curated-sad',
    title: 'Triste / Sad',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/sad/a0cfe9c9354c1c28.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/sad/a0cfe9c9354c1c28.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['triste', 'anime', 'sad', 'cry']
  },
  {
    id: 'curated-mad',
    title: 'Bravo / Mad',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/mad/a59a0b6e35295a57.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/mad/a59a0b6e35295a57.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['bravo', 'anime', 'mad', 'angry']
  },
  {
    id: 'curated-clap',
    title: 'Aplausos / Clap',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/clap/be47a7cbb46597b1.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/clap/be47a7cbb46597b1.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'aplausos', 'anime', 'clap']
  },
  {
    id: 'curated-dance',
    title: 'Dança / Dance',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/dance/85d7da21f6cda5ef.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/dance/85d7da21f6cda5ef.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'feliz', 'anime', 'dance']
  },
  {
    id: 'curated-cheers',
    title: 'Brinde / Cheers',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/cheers/3412fc5930c6962f.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/cheers/3412fc5930c6962f.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'aplausos', 'feliz', 'cheers']
  },
  {
    id: 'curated-thumbsup',
    title: 'Joinha / Thumbs Up',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/thumbsup/SLPQSVVKVQQm.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/thumbsup/SLPQSVVKVQQm.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'aplausos', 'anime', 'thumbsup']
  },
  {
    id: 'curated-wave',
    title: 'Aceno / Wave',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/wave/2d7e6d6ab4f8c55e.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/wave/2d7e6d6ab4f8c55e.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['anime', 'feliz', 'wave']
  },
  {
    id: 'curated-hug',
    title: 'Abraço / Hug',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/hug/b726e6b16c163d04.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/hug/b726e6b16c163d04.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['anime', 'feliz', 'triste', 'hug']
  },
  {
    id: 'curated-wink',
    title: 'Piscadinha / Wink',
    previewUrl: 'https://cdn.otakugifs.xyz/gifs/wink/05c05275353e2cc3.gif',
    gifUrl: 'https://cdn.otakugifs.xyz/gifs/wink/05c05275353e2cc3.gif',
    width: 320,
    height: 240,
    provider: 'curated',
    tags: ['popular', 'risos', 'anime', 'wink']
  }
];

const FREE_CACHE_TTL_MS = 90_000;
const freeGifCache = new Map<string, { expiresAt: number; items: SafeGifItem[] }>();

function readCachedFreeGifs(key: string): SafeGifItem[] | null {
  const entry = freeGifCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    freeGifCache.delete(key);
    return null;
  }
  return entry.items;
}

function writeCachedFreeGifs(key: string, items: SafeGifItem[]) {
  if (!items.length) return;
  if (freeGifCache.size > 200) {
    const oldest = freeGifCache.keys().next().value;
    if (oldest) freeGifCache.delete(oldest);
  }
  freeGifCache.set(key, { expiresAt: Date.now() + FREE_CACHE_TTL_MS, items });
}

function normalizeTerm(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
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

function resolveOtakuReactions(q: string, category: string): string[] {
  const normCat = normalizeTerm(category);
  const normQ = normalizeTerm(q);

  if (!normQ) {
    return CATEGORY_TO_OTAKU[normCat] || CATEGORY_TO_OTAKU.popular;
  }

  if (OTAKU_REACTIONS.has(normQ)) {
    return [normQ, normQ, ...(CATEGORY_TO_OTAKU[normCat] || ['happy', 'smile'])].slice(0, 6);
  }

  for (const [pattern, reactions] of KEYWORD_TO_OTAKU) {
    if (pattern.test(normQ)) {
      return reactions;
    }
  }

  return [];
}

async function fetchOtakuGifs(reactions: string[], limit: number): Promise<SafeGifItem[]> {
  if (!reactions.length) return [];
  const targetCount = Math.min(9, Math.max(3, limit));
  const picks: string[] = [];
  for (let i = 0; i < targetCount; i++) {
    picks.push(reactions[i % reactions.length]);
  }

  const settled = await Promise.all(
    picks.map(async (reaction, idx) => {
      try {
        const res = await fetch(`https://api.otakugifs.xyz/gif?reaction=${encodeURIComponent(reaction)}`, {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'ProjectNox/1.0 (https://projectnox.com.br)'
          },
          signal: AbortSignal.timeout(3500)
        });
        if (!res.ok) return null;
        const data: any = await res.json().catch(() => null);
        const safeUrl = toSafeHttpsUrl(data?.url);
        if (!safeUrl) return null;
        return {
          id: `otaku-${reaction}-${idx}-${safeUrl.slice(-12)}`,
          title: `GIF ${reaction}`,
          previewUrl: safeUrl,
          gifUrl: safeUrl,
          width: 320,
          height: 240,
          provider: 'otakugifs' as const
        };
      } catch {
        return null;
      }
    })
  );

  const seen = new Set<string>();
  const items: SafeGifItem[] = [];
  for (const item of settled) {
    if (!item || seen.has(item.gifUrl)) continue;
    seen.add(item.gifUrl);
    items.push(item);
  }
  return items;
}

async function fetchWikimediaGifs(query: string, limit: number): Promise<SafeGifItem[]> {
  if (!query) return [];
  const cacheKey = `wiki:${normalizeTerm(query)}:${limit}`;
  const cached = readCachedFreeGifs(cacheKey);
  if (cached) return cached;

  const url = new URL('https://commons.wikimedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrnamespace', '6');
  url.searchParams.set('gsrsearch', `filetype:bitmap gif ${query}`);
  url.searchParams.set('gsrlimit', String(Math.min(18, Math.max(6, limit))));
  url.searchParams.set('prop', 'imageinfo');
  url.searchParams.set('iiprop', 'url|size|mime');
  url.searchParams.set('format', 'json');

  try {
    const res = await fetch(url.toString(), {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ProjectNox/1.0 (https://projectnox.com.br; support@projectnox.com.br)'
      },
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) return [];
    const payload: any = await res.json().catch(() => null);
    const pages = payload?.query?.pages;
    if (!pages || typeof pages !== 'object') return [];

    const items: SafeGifItem[] = [];
    for (const page of Object.values<any>(pages)) {
      const info = Array.isArray(page?.imageinfo) ? page.imageinfo[0] : null;
      if (!info) continue;
      if (info.mime && !String(info.mime).toLowerCase().includes('gif')) continue;
      if (typeof info.size === 'number' && info.size > 12 * 1024 * 1024) continue;
      const safeUrl = toSafeHttpsUrl(info.url);
      if (!safeUrl || !/\.gif(\?|$)/i.test(safeUrl)) continue;

      const rawTitle = String(page?.title || 'GIF').replace(/^File:/i, '').replace(/\.gif$/i, '');
      items.push({
        id: `wiki-${page.pageid || items.length}`,
        title: rawTitle.slice(0, 80) || 'GIF',
        previewUrl: safeUrl,
        gifUrl: safeUrl,
        width: Number(info.width) || 320,
        height: Number(info.height) || 240,
        provider: 'wikimedia'
      });
      if (items.length >= limit) break;
    }

    writeCachedFreeGifs(cacheKey, items);
    return items;
  } catch {
    return [];
  }
}

function getCuratedFallback(q: string, category: string, limit: number): SafeGifItem[] {
  const normQ = normalizeTerm(q);
  const normCat = normalizeTerm(category);

  let matched = CURATED_FALLBACK_CATALOG.filter((entry) => {
    if (normQ) {
      return (
        entry.tags.some((t) => normQ.includes(t) || t.includes(normQ)) ||
        normalizeTerm(entry.title).includes(normQ)
      );
    }
    if (normCat && normCat !== 'popular') {
      return entry.tags.includes(normCat);
    }
    return true;
  });

  if (matched.length === 0) {
    matched = CURATED_FALLBACK_CATALOG;
  }

  return matched.slice(0, limit).map(({ tags: _tags, ...item }) => item);
}

export const GET: RequestHandler = async ({ url, platform }: any) => {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
  const category = (url.searchParams.get('category') || '').trim().slice(0, 40);
  const searchQuery = q || (category && category !== 'popular' ? category : '');
  const rawLimit = Number(url.searchParams.get('limit') || 18);
  const limit = Number.isFinite(rawLimit) ? Math.min(30, Math.max(1, Math.trunc(rawLimit))) : 18;

  const klipyKey = readEnvKey(platform, 'KLIPY_API_KEY');
  const giphyKey = readEnvKey(platform, 'GIPHY_API_KEY');

  // Tier 1: Paid/API-key providers when configured
  if (klipyKey) {
    try {
      const items = await fetchKlipyGifs(klipyKey, searchQuery, limit);
      if (items && items.length > 0) {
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
      // Fall through to GIPHY / Tier-2 free providers
    }
  }

  if (giphyKey) {
    try {
      const items = await fetchGiphyGifs(giphyKey, searchQuery, limit);
      if (items && items.length > 0) {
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
      // Fall through to Tier-2 free providers
    }
  }

  // Tier 2: Keyless free providers (OtakuGIFs + Wikimedia Commons + Curated fallback)
  const otakuCacheKey = `otaku:${normalizeTerm(q)}:${normalizeTerm(category)}:${limit}`;
  const cachedFree = readCachedFreeGifs(otakuCacheKey);
  if (cachedFree && cachedFree.length > 0) {
    return json(
      {
        ok: true,
        available: true,
        reason: null,
        provider: cachedFree[0].provider,
        items: cachedFree.slice(0, limit)
      },
      { headers: { 'Cache-Control': 'public, max-age=60' } }
    );
  }

  const mappedReactions = resolveOtakuReactions(q, category);
  let freeItems: SafeGifItem[] = [];
  let freeProvider: SafeGifItem['provider'] = 'otakugifs';

  if (mappedReactions.length > 0) {
    freeItems = await fetchOtakuGifs(mappedReactions, limit);
  }

  if (q && freeItems.length < 4) {
    const wikiItems = await fetchWikimediaGifs(q, limit - freeItems.length);
    if (wikiItems.length > 0) {
      if (freeItems.length === 0) freeProvider = 'wikimedia';
      const seenUrls = new Set(freeItems.map((i) => i.gifUrl));
      for (const w of wikiItems) {
        if (!seenUrls.has(w.gifUrl)) {
          seenUrls.add(w.gifUrl);
          freeItems.push(w);
        }
      }
    }
  }

  if (freeItems.length === 0) {
    freeItems = getCuratedFallback(q, category, limit);
    freeProvider = 'curated';
  } else {
    writeCachedFreeGifs(otakuCacheKey, freeItems);
  }

  return json(
    {
      ok: true,
      available: true,
      reason: null,
      provider: freeProvider,
      items: freeItems.slice(0, limit)
    },
    { headers: { 'Cache-Control': 'public, max-age=60' } }
  );
};
