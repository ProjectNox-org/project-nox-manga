import { error } from '@sveltejs/kit';
import { RESERVED_ADMIN_WORK_SLUGS } from '$lib/admin-urls';
import { chapterUrlSlug } from '$lib/chapter-identity';
import { withPostgresTransaction } from '$lib/server/postgres';
import { isSiteAdminRole } from '$lib/role-labels';
import { CURATED_COSMETIC_ITEMS } from '$lib/cosmetics-catalog';
import { invalidateSiteSettings } from '$lib/server/site-settings-cache';

// Port of the PL/pgSQL public.editor_action (Supabase era). The supabase-zero change (e094f6f, 2026-11-03)
// dropped the RPC dispatch, and PG18 production never had the function, so saving works, tags and shop items,
// publishing and archiving answered 400 (B-044). Role checks stay in /api/action, before this is called.
// 'scan' is not ported: the admin Scans screen belongs to the Scans rework.
export const EDITOR_ACTIONS = ['work', 'tag', 'chapter', 'replace_pages', 'publish', 'unpublish', 'archive', 'shop_item', 'delete_shop_item', 'shop_order'] as const;
export type EditorAction = (typeof EDITOR_ACTIONS)[number];

export class EditorActionError extends Error {}

type Data = Record<string, any>;
type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

const text = (v: unknown) => (v == null ? '' : String(v));
const uuidOrNull = (v: unknown) => (text(v).trim() ? text(v).trim() : null);
// Junk becomes null so the column defaults (?? 1, ?? 99…) apply instead of sending NaN to Postgres.
const intOrNull = (v: unknown) => {
  const n = Number.parseInt(text(v), 10);
  return Number.isNaN(n) ? null : n;
};

const WORK_KINDS = ['MANGA', 'MANHWA', 'MANHUA', 'WEBTOON', 'UNKNOWN'];
const WORK_STATUSES = ['ONGOING', 'COMPLETED', 'HIATUS', 'CANCELLED', 'UNKNOWN'];
// Same rule as the editor input's pattern; every production slug already matches it.
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// B-061: trims, drops empties, case-insensitive duplicates and copies of the main title; keeps the editor's order.
export function cleanAliases(raw: unknown, title: string): { aliases: string[]; dropped: number } {
  const list = Array.isArray(raw) ? raw.map((a) => String(a).trim()) : [];
  const seen = new Set([title.trim().toLocaleLowerCase('pt-BR')]);
  const aliases = list.filter((a) => {
    const key = a.toLocaleLowerCase('pt-BR');
    if (!a || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { aliases, dropped: list.filter(Boolean).length - aliases.length };
}

async function saveWork(client: Client, d: Data) {
  const title = text(d.title).trim();
  const slug = text(d.slug).trim();
  if (!title || !slug) throw new EditorActionError('Título e slug são obrigatórios.');
  if (!SLUG_RE.test(slug) || slug.length > 200 || RESERVED_ADMIN_WORK_SLUGS.has(slug)) {
    throw new EditorActionError('Slug inválido ou reservado (ex.: “nova” não pode ser usado como slug). Use letras minúsculas, números e hífens.');
  }
  const { aliases, dropped: aliasesDropped } = cleanAliases(d.aliases, title);
  // works.kind/status have no CHECK constraint on PG18; UNKNOWN exists in production (Importer) and must stay saveable.
  if (!WORK_KINDS.includes(d.kind)) throw new EditorActionError('Formato da obra inválido.');
  if (!WORK_STATUSES.includes(d.status)) throw new EditorActionError('Status da obra inválido.');
  const year = intOrNull(d.year);
  if ((text(d.year).trim() && year == null) || (year != null && (year < 1900 || year > 2100))) {
    throw new EditorActionError('Ano inválido.');
  }
  const rating = d.content_rating === 'ADULT_18' || (intOrNull(d.age_rating) ?? 0) >= 18 ? 'ADULT_18' : 'GENERAL';
  const ageRating = rating === 'ADULT_18' ? 18 : (intOrNull(d.age_rating) ?? 12);
  // B-053 + editorial_version: optimistic check using dedicated editorial_version (never bumped by views/Importer),
  // with expected_updated_at fallback for legacy callers without expected_editorial_version.
  const expectedEditorialVersion = intOrNull(d.expected_editorial_version);
  const expectedUpdatedAt = text(d.expected_updated_at).trim() || null;
  if (uuidOrNull(d.id)) {
    const cur = await client.query(
      `SELECT editorial_version,
              date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $2::timestamptz) AS same
       FROM public.works WHERE id = $1::uuid FOR UPDATE`,
      [uuidOrNull(d.id), expectedUpdatedAt]
    );
    // B30-017: an id means "edit"; the upsert below would recreate a work deleted meanwhile in another session.
    if (!cur.rows[0]) error(409, 'Esta obra foi excluída enquanto você editava. Nada foi salvo.');
    if (d.force_overwrite !== true) {
      if (expectedEditorialVersion != null && cur.rows[0].editorial_version != null) {
        if (Number(cur.rows[0].editorial_version) !== expectedEditorialVersion) {
          error(
            409,
            'Esta obra foi alterada em outra aba ou por outra pessoa depois que você a abriu. Recarregue a página ou confirme se deseja sobrescrever.'
          );
        }
      } else if (expectedUpdatedAt && !cur.rows[0].same) {
        error(
          409,
          'Esta obra foi alterada em outra aba ou por outra pessoa depois que você a abriu. Recarregue a página para ver a versão atual antes de salvar.'
        );
      }
    }
  }
  // B-060: the slug before this save goes into the audit entry, so /obra/<old-slug> can redirect.
  // B30-022: the row before this save also feeds the audit diff.
  const before = uuidOrNull(d.id)
    ? (await client.query(
        `SELECT slug, title, aliases, synopsis, description, author, artist, kind, status, year, age_rating, content_rating, cover_id,
                ARRAY(SELECT tag_id::text FROM public.work_tags WHERE work_id = w.id AND NOT system_generated ORDER BY 1) AS tags
         FROM public.works w WHERE id = $1::uuid`,
        [uuidOrNull(d.id)]
      )).rows[0]
    : null;
  const prev = before?.slug ?? null;
  const res = await client.query(
    `INSERT INTO public.works (id, slug, title, aliases, synopsis, description, author, artist, kind, status, year, age_rating, content_rating, cover_id)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4::text[], $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::uuid)
     ON CONFLICT (id) DO UPDATE SET
       slug = EXCLUDED.slug, title = EXCLUDED.title, aliases = EXCLUDED.aliases, synopsis = EXCLUDED.synopsis,
       description = EXCLUDED.description, author = EXCLUDED.author, artist = EXCLUDED.artist, kind = EXCLUDED.kind,
       status = EXCLUDED.status, year = EXCLUDED.year, age_rating = EXCLUDED.age_rating,
       content_rating = EXCLUDED.content_rating, cover_id = EXCLUDED.cover_id, updated_at = now(),
       editorial_version = public.works.editorial_version + 1
     RETURNING id, editorial_version, updated_at`,
    [
      uuidOrNull(d.id),
      slug,
      title,
      aliases,
      text(d.synopsis),
      text(d.description),
      text(d.author),
      text(d.artist),
      d.kind,
      d.status,
      intOrNull(d.year),
      ageRating,
      rating,
      uuidOrNull(d.cover_id),
    ]
  );
  const id: string = res.rows[0].id;

  // Editor-chosen tags are replaced; system-generated rating tags are managed below.
  await client.query(`DELETE FROM public.work_tags WHERE work_id = $1 AND NOT system_generated`, [id]);
  await client.query(
    `INSERT INTO public.work_tags (work_id, tag_id, system_generated)
     SELECT $1, t::uuid, false FROM unnest($2::text[]) AS t
     -- B-073: rating terms follow content_rating only; a hand-picked +18 tag made a GENERAL work look adult.
     WHERE t::uuid NOT IN (SELECT id FROM public.tags WHERE slug IN ('adulto-18', 'pornhwa'))
     ON CONFLICT DO NOTHING`,
    [id, Array.isArray(d.tags) ? d.tags.map(String) : []]
  );
  await client.query(
    `WITH adult AS (SELECT id FROM public.tags WHERE slug = 'adulto-18'),
          porn AS (SELECT id FROM public.tags WHERE slug = 'pornhwa'),
          wanted AS (
            SELECT id FROM adult WHERE $2 = 'ADULT_18'
            UNION ALL SELECT id FROM porn WHERE $2 = 'ADULT_18' AND $3 = 'MANHWA'
          ),
          removed AS (
            DELETE FROM public.work_tags wt
            WHERE wt.work_id = $1 AND wt.system_generated
              AND wt.tag_id IN (SELECT id FROM adult UNION ALL SELECT id FROM porn)
              AND wt.tag_id NOT IN (SELECT id FROM wanted)
          )
     INSERT INTO public.work_tags (work_id, tag_id, system_generated)
     SELECT $1, id, true FROM wanted ON CONFLICT DO NOTHING`,
    [id, rating, d.kind]
  );

  if (Array.isArray(d.scans)) {
    await client.query(`DELETE FROM public.work_scans WHERE work_id = $1`, [id]);
    await client.query(
      `INSERT INTO public.work_scans (work_id, scan_id, is_primary)
       SELECT $1, (s->>'scan_id')::uuid, COALESCE((s->>'is_primary')::boolean, false)
       FROM jsonb_array_elements($2::jsonb) AS s`,
      [id, JSON.stringify(d.scans)]
    );
    if (d.apply_to_chapters === true || d.apply_to_chapters === 'true') {
      await client.query(
        `DELETE FROM public.chapter_scans WHERE chapter_id IN (SELECT id FROM public.chapters WHERE work_id = $1)`,
        [id]
      );
      await client.query(
        `INSERT INTO public.chapter_scans (chapter_id, scan_id)
         SELECT c.id, ws.scan_id FROM public.chapters c JOIN public.work_scans ws ON ws.work_id = c.work_id
         WHERE c.work_id = $1 ON CONFLICT DO NOTHING`,
        [id]
      );
    }
  }
  const after: Record<string, unknown> = {
    slug, title, aliases, synopsis: text(d.synopsis), description: text(d.description), author: text(d.author), artist: text(d.artist),
    kind: d.kind, status: d.status, year: intOrNull(d.year), age_rating: ageRating, content_rating: rating, cover_id: uuidOrNull(d.cover_id),
    tags: (Array.isArray(d.tags) ? d.tags.map(String) : []).sort(),
  };
  const changes = before
    ? Object.fromEntries(Object.keys(after)
        .filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null))
        .map((k) => [k, { before: before[k] ?? null, after: after[k] ?? null }]))
    : null;
  return {
    id,
    slug,
    editorial_version: res.rows[0].editorial_version != null ? Number(res.rows[0].editorial_version) : undefined,
    updated_at: res.rows[0].updated_at ?? undefined,
    aliases_dropped: aliasesDropped,
    ...(prev && prev !== slug ? { previous_slug: prev } : {}),
    ...(changes ? { changes } : {})
  };
}

async function saveTag(client: Client, d: Data) {
  const name = text(d.name).trim();
  if (!name || !text(d.slug).trim()) throw new EditorActionError('Nome e slug são obrigatórios.');
  // B-069: name the existing term instead of the generic unique-violation 409 (same normalization as the unique index).
  const dup = await client.query(
    `SELECT name, kind FROM public.tags
     WHERE (lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = lower(regexp_replace(btrim($1), '\\s+', ' ', 'g')) OR slug = $2)
       AND id IS DISTINCT FROM $3::uuid LIMIT 1`,
    [name, text(d.slug).trim(), uuidOrNull(d.id)]
  );
  if (dup.rows[0]) {
    const kindLabel = dup.rows[0].kind === 'GENRE' ? 'gênero' : 'tag';
    throw new EditorActionError(`Já existe o ${kindLabel} “${dup.rows[0].name}”. Use o termo existente ou escolha outro nome.`);
  }
  const res = await client.query(
    `INSERT INTO public.tags (id, name, slug, kind) VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, slug = EXCLUDED.slug, kind = EXCLUDED.kind
     RETURNING id`,
    [uuidOrNull(d.id), name, text(d.slug).trim(), d.kind]
  );
  return { id: res.rows[0].id as string };
}

async function writePages(client: Client, chapterId: string, raw: unknown) {
  const pages = Array.isArray(raw) ? raw.map(String) : [];
  if (pages.length < 1 || pages.length > 500) throw new EditorActionError('Selecione de 1 a 500 páginas');
  if (pages.some((p) => !uuidOrNull(p))) throw new EditorActionError('Upload incompleto');
  await client.query(`DELETE FROM public.pages WHERE chapter_id = $1`, [chapterId]);
  const ins = await client.query(
    `INSERT INTO public.pages (chapter_id, position, media_id, width, height)
     SELECT $1, p.ord::integer, m.id, m.width, m.height
     FROM unnest($2::uuid[]) WITH ORDINALITY p(media_id, ord) JOIN public.media m ON m.id = p.media_id`,
    [chapterId, pages]
  );
  if (ins.rowCount !== pages.length) throw new EditorActionError('Upload incompleto');
  return pages;
}

// M08-ZIP: explicit replacement of an existing (even published) chapter's pages from the batch uploader.
// Keeps the chapter row (id, comments, history); the audit carries the page lists before/after.
async function replaceChapterPages(client: Client, d: Data) {
  const id = uuidOrNull(d.id);
  const workId = uuidOrNull(d.work_id);
  if (!id || !workId) throw new EditorActionError('Capítulo não informado');
  if (d.confirmed_replace !== true) throw new EditorActionError('Confirme a substituição das páginas deste capítulo');
  const cur = await client.query(
    `SELECT ARRAY(SELECT media_id::text FROM public.pages WHERE chapter_id = c.id ORDER BY position) AS pages
     FROM public.chapters c WHERE c.id = $1 AND c.work_id = $2 FOR UPDATE`,
    [id, workId]
  );
  if (!cur.rows[0]) throw new EditorActionError('Capítulo não encontrado nesta obra');
  const after = await writePages(client, id, d.pages);
  return { id, changes: { pages: { before: cur.rows[0].pages, after } } };
}

// B-072: port of public.editor_chapter_identity_action(), which authorized with is_editor()/auth.uid(); production
// (PG18) has neither, so every chapter save from the panel failed. Same rules; the route checks the role.
async function saveChapter(client: Client, d: Data) {
  const t = (k: string) => (typeof d[k] === 'string' ? (d[k] as string).trim() : d[k] == null ? '' : String(d[k]).trim());
  const id = uuidOrNull(d.id) ?? crypto.randomUUID();
  const workId = uuidOrNull(d.work_id);
  if (!workId) throw new EditorActionError('Obra do capítulo não informada');
  const displayNumber = t('display_number') || t('title');
  const canonicalKey = t('canonical_chapter_key');
  const orderKey = t('chapter_order_key');
  const kind = t('chapter_kind').toLowerCase() || 'chapter';
  if (!displayNumber || !canonicalKey || !orderKey) throw new EditorActionError('Identidade canônica do capítulo incompleta');
  if (kind !== 'chapter' && kind !== 'special') throw new EditorActionError('Tipo de capítulo inválido');
  let num: string | null = null;
  if (t('number')) {
    if (!/^[0-9]+(\.[0-9]+)?$/.test(t('number'))) throw new EditorActionError('Número legado inválido');
    num = t('number');
  }
  // B-075: name the chapter that already holds this number instead of the generic unique-violation 409.
  const clash = await client.query(
    `SELECT display_number FROM public.chapters WHERE work_id = $1 AND canonical_chapter_key = $2 AND id <> $3 LIMIT 1`,
    [workId, canonicalKey, id]
  );
  if (clash.rows[0]) {
    throw new EditorActionError(`Esta obra já tem o capítulo “${clash.rows[0].display_number}” com essa numeração. Use outro número ou edite o existente.`);
  }
  const cur = await client.query(`SELECT published_at FROM public.chapters WHERE id = $1 FOR UPDATE`, [id]);
  if (cur.rows[0]?.published_at) throw new EditorActionError('Despublique o capítulo antes de editar suas páginas');
  const editionVal = t('edition') || 'default';
  const languageVal = t('language') || 'und';
  const titleVal = d.title == null ? '' : String(d.title);
  await client.query(
    `INSERT INTO public.chapters (id, work_id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, edition, language, title)
     VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (id) DO UPDATE SET number = EXCLUDED.number, display_number = EXCLUDED.display_number,
       canonical_chapter_key = EXCLUDED.canonical_chapter_key, chapter_order_key = EXCLUDED.chapter_order_key,
       chapter_kind = EXCLUDED.chapter_kind, edition = EXCLUDED.edition, language = EXCLUDED.language, title = EXCLUDED.title`,
    [id, workId, num, displayNumber, canonicalKey, orderKey, kind, editionVal, languageVal, titleVal]
  );
  if ('pages' in d) await writePages(client, id, d.pages);
  if ('scans' in d) {
    await client.query(`DELETE FROM public.chapter_scans WHERE chapter_id = $1`, [id]);
    const scans = (Array.isArray(d.scans) ? d.scans : []).map((x) => uuidOrNull(x)).filter(Boolean);
    if (scans.length) {
      await client.query(`INSERT INTO public.chapter_scans (chapter_id, scan_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`, [id, scans]);
    }
  } else {
    await client.query(
      `INSERT INTO public.chapter_scans (chapter_id, scan_id) SELECT $1, scan_id FROM public.work_scans WHERE work_id = $2 ON CONFLICT DO NOTHING`,
      [id, workId]
    );
  }
  const dupCountRes = await client.query(
    `SELECT id, number, display_number, canonical_chapter_key, chapter_kind, edition, language, title
       FROM public.chapters WHERE work_id = $1`,
    [workId]
  ).catch(() => ({ rows: [] as any[] }));
  const baseSlug = chapterUrlSlug(
    { id, number: num, display_number: displayNumber, canonical_chapter_key: canonicalKey, chapter_kind: kind, edition: editionVal, language: languageVal, title: titleVal },
    false
  );
  const sameBase = (dupCountRes.rows || []).filter((r: any) => chapterUrlSlug(r, false) === baseSlug).length;
  const chapterSlug = chapterUrlSlug(
    { id, number: num, display_number: displayNumber, canonical_chapter_key: canonicalKey, chapter_kind: kind, edition: editionVal, language: languageVal, title: titleVal },
    sameBase > 1
  );
  return { id, chapterSlug };
}

async function publishChapter(client: Client, d: Data) {
  const id = uuidOrNull(d.id);
  if (!id) throw new EditorActionError('Capítulo inexistente');
  // Row lock: two editors publishing the same chapter notify the followers once.
  const ch = await client.query(`SELECT work_id, published_at FROM public.chapters WHERE id = $1 FOR UPDATE`, [id]);
  if (!ch.rows[0]) throw new EditorActionError('Capítulo inexistente');
  const workId = ch.rows[0].work_id;
  const pages = await client.query(`SELECT 1 FROM public.pages WHERE chapter_id = $1 LIMIT 1`, [id]);
  if (!pages.rows[0]) throw new EditorActionError('Envie as páginas antes de publicar');
  const ready = await client.query(
    `SELECT 1 FROM public.works WHERE id = $1 AND cover_id IS NOT NULL AND length(trim(synopsis)) > 0`,
    [workId]
  );
  if (!ready.rows[0]) throw new EditorActionError('Preencha a capa e a sinopse da obra antes de publicar');
  if (!(d.confirmed_final === true || d.confirmed_final === 'true')) {
    throw new EditorActionError('Confirme que este é o material final revisado');
  }
  if (ch.rows[0].published_at) return { id, already: true };
  await client.query(`UPDATE public.chapters SET published_at = now() WHERE id = $1`, [id]);
  await client.query(`UPDATE public.works SET published = true, updated_at = now() WHERE id = $1`, [workId]);
  await client.query(
    `INSERT INTO public.notifications (user_id, kind, body, href, dedupe_key)
     SELECT l.user_id, 'chapter', w.title || ': novo capítulo disponível.', '/ler/' || $1, 'chapter:' || $1
     FROM public.library l JOIN public.works w ON w.id = l.work_id
     WHERE l.work_id = $2 AND l.following
     ON CONFLICT DO NOTHING`,
    [id, workId]
  );
  return { id };
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

async function saveShopItem(client: Client, d: Data, actorRole?: string) {
  const id = text(d.id).trim();
  const name = text(d.name).trim();
  const price = intOrNull(d.price_xp);
  if (!id || !name || price == null || Number.isNaN(price)) throw new EditorActionError('ID, nome e preço são obrigatórios.');
  if (price < 0) throw new EditorActionError('O preço não pode ser negativo.');
  const isAnimated = d.is_animated === true || d.is_animated === 'true';
  const rawColor = d.style_data && typeof d.style_data === 'object' ? d.style_data.color : undefined;
  const colorStr = rawColor == null ? '' : String(rawColor).trim();
  if (d.kind === 'NAME_COLOR' && !isAnimated && colorStr !== '' && !HEX_COLOR.test(colorStr)) {
    throw new EditorActionError('Cor inválida: use o formato hexadecimal #RRGGBB.');
  }
  if (d.create === true) {
    const existing = await client.query(`SELECT id, name, status, is_active FROM public.shop_items WHERE id = $1 LIMIT 1`, [id]);
    if (existing.rows[0]) {
      const ex = existing.rows[0];
      const archivedHint = ex.is_active === false || ex.status === 'ARCHIVED' ? ' (item arquivado/desativado)' : '';
      error(409, `Já existe um item com o ID "${id}" (${ex.name}${archivedHint}). Escolha outro ID ou edite o item existente.`);
    }
  }
  // B24-017: pricing is economic, so Staff edits cosmetics but only Líder/Moderador create items or change prices.
  if (!isSiteAdminRole(actorRole)) {
    const row = await client.query(`SELECT price_xp FROM public.shop_items WHERE id = $1 FOR UPDATE`, [id]);
    const current = row.rows[0] ? Number(row.rows[0].price_xp) : CURATED_COSMETIC_ITEMS.find((c) => c.id === id)?.price_xp;
    if (current == null || current !== price) {
      throw Object.assign(new EditorActionError('Somente Líder ou Moderador cria itens ou altera preços da loja.'), { code: '42501' });
    }
  }
  // A create never overwrites; an edit updates in place via ON CONFLICT (id) DO UPDATE.
  await client.query(
    `INSERT INTO public.shop_items (id, name, description, kind, price_xp, rarity, is_animated, min_level, is_active, status, order_index, asset_url, style_data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
     ${d.create === true ? '' : `ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name, description = EXCLUDED.description, kind = EXCLUDED.kind, price_xp = EXCLUDED.price_xp,
       rarity = EXCLUDED.rarity, is_animated = EXCLUDED.is_animated, min_level = EXCLUDED.min_level,
       is_active = EXCLUDED.is_active, status = EXCLUDED.status, order_index = EXCLUDED.order_index,
       asset_url = EXCLUDED.asset_url, style_data = EXCLUDED.style_data`}`,
    [
      id,
      name,
      text(d.description),
      d.kind,
      price,
      d.rarity || 'COMUM',
      isAnimated,
      intOrNull(d.min_level) ?? 1,
      d.is_active === undefined ? true : d.is_active === true || d.is_active === 'true',
      d.status || 'ACTIVE',
      intOrNull(d.order_index) ?? 99,
      text(d.asset_url),
      JSON.stringify(d.style_data && typeof d.style_data === 'object' ? d.style_data : {}),
    ]
  );
  return { id };
}

// B25-017: one transaction renumbers the given items (10, 20, ...) so a reorder never half-applies.
// shortcut: curated items without a shop_items row are skipped (keep catalog order); save them once to make them reorderable.
async function reorderShopItems(client: Client, d: Data) {
  const ids = Array.isArray(d.ids) ? d.ids.map((v: unknown) => text(v).trim()).filter(Boolean) : [];
  if (!ids.length || ids.length > 300 || new Set(ids).size !== ids.length) throw new EditorActionError('Lista de ordem inválida.');
  const res = await client.query(
    `UPDATE public.shop_items s SET order_index = o.pos * 10
       FROM unnest($1::text[]) WITH ORDINALITY AS o(id, pos) WHERE s.id = o.id`,
    [ids]
  );
  return { id: 'shop_order', updated: res.rowCount ?? 0 };
}

async function deleteShopItem(client: Client, d: Data) {
  const id = text(d.id).trim();
  if (!id) throw new EditorActionError('Item inexistente');
  // Items someone owns are archived, never deleted, to keep member inventories valid.
  const owned = await client.query(`SELECT 1 FROM public.member_inventory WHERE item_id = $1 LIMIT 1`, [id]);
  if (owned.rows[0]) {
    await client.query(`UPDATE public.shop_items SET is_active = false, status = 'ARCHIVED' WHERE id = $1`, [id]);
    return { id, archived: true, message: 'Item arquivado para proteger inventários de usuários.' };
  }
  const del = await client.query(`DELETE FROM public.shop_items WHERE id = $1 RETURNING asset_url`, [id]);
  // B25-018: the caller discards the image after commit if nothing else uses it (see media-discard.ts)
  const assetMediaId = String(del.rows[0]?.asset_url || '').match(/^\/media\/([0-9a-f-]{36})(?:[?#]|$)/i)?.[1];
  return assetMediaId ? { id, assetMediaId } : { id };
}

export async function runEditorAction(action: EditorAction, data: Data, actorId: string, platformEnv?: any, actorRole?: string) {
  return withPostgresTransaction(platformEnv, async (client: Client) => {
    let result: Record<string, unknown>;
    if (action === 'work') result = await saveWork(client, data);
    else if (action === 'tag') result = await saveTag(client, data);
    else if (action === 'chapter') result = await saveChapter(client, data);
    else if (action === 'replace_pages') result = await replaceChapterPages(client, data);
    else if (action === 'publish') result = await publishChapter(client, data);
    else if (action === 'unpublish') {
      await client.query(`UPDATE public.chapters SET published_at = NULL WHERE id = $1`, [uuidOrNull(data.id)]);
      result = { id: data.id };
    } else if (action === 'archive') {
      await client.query(`UPDATE public.works SET published = false, updated_at = now() WHERE id = $1`, [uuidOrNull(data.id)]);
      result = { id: data.id };
    } else if (action === 'shop_item') result = await saveShopItem(client, data, actorRole);
    else if (action === 'shop_order') result = await reorderShopItems(client, data);
    else result = await deleteShopItem(client, data);

    // target_id is a uuid; shop item ids are text, so they go only in metadata (as the original did, failing instead).
    const target = typeof result.id === 'string' && /^[0-9a-f-]{36}$/i.test(result.id) ? result.id : null;
    await client.query(
      `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, $2, $3, $4::jsonb)`,
      [actorId, action, target, JSON.stringify({ ...data, ...(result.previous_slug ? { previous_slug: result.previous_slug } : {}), ...(result.changes ? { changes: result.changes } : {}) })]
    );
    return { ok: true, ...result };
  });
}

// Port of public.owner_action for the actions the panel still calls ('role'/'suspend' live in admin-rbac.ts).
export const OWNER_ACTIONS = ['setting', 'delete_work', 'delete_chapter', 'moderate', 'toggle_test_account'] as const;
export type OwnerAction = (typeof OWNER_ACTIONS)[number];

// The settings table also holds the Importer's control state (importer_protective_stop, importer_p0_cycle_state…);
// only the public site keys may be edited from the panel.
export const PUBLIC_SETTING_KEYS = ['site_name', 'description', 'contact'] as const;

// eslint-disable-next-line no-control-regex -- remove caracteres de controle de propósito
const SETTING_CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F]/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Server-side rules for the panel's public settings; the returned value is the trimmed one to store.
export function validateSettingValue(key: string, raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (!(PUBLIC_SETTING_KEYS as readonly string[]).includes(key)) {
    return { ok: false, error: 'Esta configuração não pode ser alterada pelo painel.' };
  }
  const value = text(raw).trim();
  if (SETTING_CONTROL_RE.test(value) || (key !== 'description' && value.includes('\n'))) {
    return { ok: false, error: 'O valor contém caracteres inválidos.' };
  }
  if (key === 'site_name' && (value.length < 2 || value.length > 80)) {
    return { ok: false, error: 'O nome deve ter entre 2 e 80 caracteres.' };
  }
  if (key === 'description' && value.length > 500) {
    return { ok: false, error: 'A descrição deve ter no máximo 500 caracteres.' };
  }
  if (key === 'contact' && value && (value.length > 254 || !EMAIL_RE.test(value))) {
    return { ok: false, error: 'Informe um e-mail válido (até 254 caracteres) ou deixe em branco.' };
  }
  return { ok: true, value };
}

export async function runOwnerAction(action: OwnerAction, data: Data, actorId: string, platformEnv?: any) {
  const out = await withPostgresTransaction(platformEnv, async (client: Client) => {
    const target: string | null = uuidOrNull(data.id);
    let res: { rowCount?: number | null };
    if (action === 'setting') {
      const key = text(data.key);
      const checked = validateSettingValue(key, data.value);
      if (!checked.ok) throw new EditorActionError(checked.error);
      const cur = await client.query(`SELECT value FROM public.settings WHERE key = $1 FOR UPDATE`, [key]);
      if (!cur.rows[0]) throw new EditorActionError('Configuração inexistente.');
      const before = cur.rows[0].value;
      if (before === checked.value) return { ok: true, unchanged: true };
      await client.query(`UPDATE public.settings SET value = $2 WHERE key = $1`, [key, checked.value]);
      const metadata: Record<string, unknown> = { key, before, after: checked.value };
      if (typeof data.reverted_audit_id === 'number') metadata.reverted_audit_id = data.reverted_audit_id;
      await client.query(
        `INSERT INTO public.audit_log (actor_id, action, target_id, metadata) VALUES ($1, 'setting', NULL, $2::jsonb)`,
        [actorId, JSON.stringify(metadata)]
      );
      return { ok: true };
    } else {
      if (!target) throw new EditorActionError('Registro inexistente');
      const sql = {
        delete_work: `DELETE FROM public.works WHERE id = $1`,
        delete_chapter: `DELETE FROM public.chapters WHERE id = $1`,
        moderate: `UPDATE public.comments SET removed = $2::boolean WHERE id = $1`,
        toggle_test_account: `UPDATE public.members SET is_test = $2::boolean WHERE id = $1`,
      }[action];
      const flag = action === 'moderate' ? data.removed : data.is_test;
      res = await client.query(sql, action.startsWith('delete_') ? [target] : [target, flag === true || flag === 'true']);
    }
    if (!res.rowCount) throw new EditorActionError('Nenhum registro encontrado para esta ação.');
    await client.query(`INSERT INTO public.audit_log (actor_id, action, target_id) VALUES ($1, $2, $3)`, [actorId, action, target]);
    return { ok: true };
  });
  // After the commit, so a concurrent read cannot re-cache the old value.
  if (action === 'setting') invalidateSiteSettings();
  return out;
}
