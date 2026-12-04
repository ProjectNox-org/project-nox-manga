// M27: shared rules for the admin season screens. Times are stored as timestamptz; the panel shows them in
// America/Sao_Paulo (the site's timezone) and accepts naive "YYYY-MM-DDTHH:mm" as Brasília time.

export const SEASON_TZ = 'America/Sao_Paulo';

// Same order as the public /ranking (ranking/+page.server.ts): XP, then the older account, then id.
export const RANK_XP_SQL = 'GREATEST(COALESCE(m.season_xp, 0), COALESCE(m.xp, 0))';
export const RANK_ORDER_SQL = `${RANK_XP_SQL} DESC, m.created_at ASC, m.id ASC`;

// agendada = never active and not closed; encerrada = has a reset record or its end passed while inactive.
export const SEASON_STATUS_SQL = `CASE WHEN s.is_active THEN 'ativa'
  WHEN EXISTS (SELECT 1 FROM public.season_resets r WHERE r.season_id = s.id) OR s.ends_at <= now() THEN 'encerrada'
  ELSE 'agendada' END`;

const MAX_DAYS = 366;

/** Brasília has no DST since 2019, so a naive local time is always -03:00. */
export function parseSeasonDate(value: unknown): Date | null {
  const s = String(value ?? '').trim();
  if (!s) return null;
  const withZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s}${s.length === 16 ? ':00' : ''}-03:00` : s;
  const d = new Date(withZone);
  return Number.isNaN(d.getTime()) ? null : d;
}

export type SeasonInput = { name: string; startsAt: Date; endsAt: Date; rulesText: string };

export function validateSeasonInput(body: any): { ok: true; value: SeasonInput } | { ok: false; error: string } {
  const name = String(body?.name ?? '').trim();
  if (name.length < 3 || name.length > 80) return { ok: false, error: 'O nome precisa ter de 3 a 80 caracteres.' };
  const startsAt = parseSeasonDate(body?.starts_at);
  const endsAt = parseSeasonDate(body?.ends_at);
  if (!startsAt || !endsAt) return { ok: false, error: 'Informe data e hora de início e de fim.' };
  if (endsAt.getTime() <= startsAt.getTime()) return { ok: false, error: 'A data de fim precisa ser depois da data de início.' };
  if (endsAt.getTime() <= Date.now()) return { ok: false, error: 'A data de fim já passou.' };
  if (endsAt.getTime() - startsAt.getTime() > MAX_DAYS * 86_400_000) return { ok: false, error: `Uma temporada dura no máximo ${MAX_DAYS} dias.` };
  const rulesText = String(body?.rules_text ?? '').trim().slice(0, 2000);
  return { ok: true, value: { name, startsAt, endsAt, rulesText } };
}

/** Any other ativa/agendada season whose period overlaps [startsAt, endsAt). */
export async function findOverlap(client: any, input: SeasonInput, exceptId: string | null) {
  const { rows } = await client.query(
    `SELECT s.id, s.name FROM public.seasons s
      WHERE ($3::text IS NULL OR s.id <> $3) AND (${SEASON_STATUS_SQL}) <> 'encerrada'
        AND s.starts_at < $2::timestamptz AND s.ends_at > $1::timestamptz
      LIMIT 1`,
    [input.startsAt.toISOString(), input.endsAt.toISOString(), exceptId]
  );
  return rows[0] ?? null;
}

export const SEASONS_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('nox:seasons'))`;

/** "2026-12-04 18:30:00 -03:00" — explicit offset so a CSV opened elsewhere keeps the real instant. */
export function formatSaoPaulo(d: Date | string | null): string {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: SEASON_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} -03:00`;
}
