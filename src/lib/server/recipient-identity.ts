import { executePostgresSql } from './postgres';

export interface RecipientIdentityFields {
  displayName?: string | null;
  username?: string | null;
  metaDisplayName?: string | null;
  metaUsername?: string | null;
  fallbackName?: string | null;
}

export interface RecipientContact {
  email: string | null;
  name: string | undefined;
}

const CACHE_TTL_MS = 60_000;
const contactCache = new Map<string, { value: RecipientContact; expires: number }>();

function cleanEmailField(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const EMAIL_LIKE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_GREETING_NAME_LENGTH = 80;

function sanitizeIdentityCandidate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (!collapsed) return undefined;
  if (EMAIL_LIKE_RE.test(collapsed) || UUID_LIKE_RE.test(collapsed)) return undefined;
  return collapsed.length > MAX_GREETING_NAME_LENGTH
    ? collapsed.slice(0, MAX_GREETING_NAME_LENGTH).trim()
    : collapsed;
}

function cleanText(raw: unknown): string | undefined {
  return sanitizeIdentityCandidate(raw);
}

function cleanHandle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^@+/, '').trim();
  return sanitizeIdentityCandidate(trimmed);
}

/**
 * Formats the recipient greeting name using real profile identity only:
 * valid display_name first, then username without leading '@', then user metadata,
 * or undefined when no valid identifier exists.
 */
export function formatRecipientGreetingName(input: RecipientIdentityFields): string | undefined {
  return (
    cleanText(input.displayName) ||
    cleanHandle(input.username) ||
    cleanText(input.metaDisplayName) ||
    cleanHandle(input.metaUsername) ||
    cleanText(input.fallbackName)
  );
}

/**
 * Invalidates the short-lived contact cache for a user after profile, handle, or email updates.
 */
export function invalidateRecipientContactCache(userId: string | null | undefined): void {
  if (!userId) return;
  contactCache.delete(String(userId));
}

/**
 * Clears the entire in-memory contact cache (intended for test isolation).
 */
export function clearRecipientContactCache(): void {
  contactCache.clear();
}

/**
 * Resolves recipient email and personalized greeting name from PostgreSQL 18
 * (`auth.users` + `public.members`) without cross-user leakage or stale 15-minute data.
 */
export async function resolveRecipientContact(
  userId: string,
  platformEnv?: any
): Promise<RecipientContact> {
  const cached = contactCache.get(userId);
  if (cached && cached.expires > Date.now()) {
    return cached.value;
  }

  let email: string | null = null;
  let name: string | undefined;
  let hasMemberColumns = false;

  try {
    const authRes = await executePostgresSql<{
      email?: string | null;
      display_name?: string | null;
      username?: string | null;
      meta_display_name?: string | null;
      meta_username?: string | null;
      name?: string | null;
    }>(
      `SELECT u.email,
              NULLIF(BTRIM(m.display_name), '') AS display_name,
              NULLIF(LTRIM(BTRIM(m.username), '@'), '') AS username,
              NULLIF(BTRIM(u.raw_user_meta_data->>'display_name'), '') AS meta_display_name,
              NULLIF(LTRIM(BTRIM(u.raw_user_meta_data->>'username'), '@'), '') AS meta_username
       FROM auth.users u
       LEFT JOIN public.members m ON m.id = u.id
       WHERE u.id = $1::uuid
       LIMIT 1;`,
      [userId],
      platformEnv
    );
    const row = authRes.rows?.[0];
    if (row) {
      email = cleanEmailField(row.email);
      hasMemberColumns = 'display_name' in row || 'username' in row;
      name = formatRecipientGreetingName({
        displayName: row.display_name,
        username: row.username,
        metaDisplayName: row.meta_display_name,
        metaUsername: row.meta_username,
        fallbackName: row.name
      });
      if (email && hasMemberColumns) {
        const value: RecipientContact = { email, name };
        contactCache.set(userId, { value, expires: Date.now() + CACHE_TTL_MS });
        return value;
      }
    }
  } catch {
    // Fall through to legacy/fallback queries
  }

  if (!email) {
    try {
      const authFallback = await executePostgresSql<{ email?: string | null }>(
        'SELECT email FROM auth.users WHERE id = $1 LIMIT 1',
        [userId],
        platformEnv
      );
      email = cleanEmailField(authFallback.rows?.[0]?.email);
    } catch {
      // Ignore
    }
  }

  if (!email) {
    try {
      const legacyRes = await executePostgresSql<{
        email?: string | null;
        display_name?: string | null;
        username?: string | null;
        name?: string | null;
      }>(
        `SELECT u.email,
                NULLIF(BTRIM(m.display_name), '') AS display_name,
                NULLIF(LTRIM(BTRIM(m.username), '@'), '') AS username,
                u.name
         FROM public."user" u
         LEFT JOIN public.members m ON m.id::text = u.id
         WHERE u.id = $1
         LIMIT 1;`,
        [userId],
        platformEnv
      );
      const row = legacyRes.rows?.[0];
      if (row) {
        email = cleanEmailField(row.email);
        name =
          name ||
          formatRecipientGreetingName({
            displayName: row.display_name,
            username: row.username,
            fallbackName: row.name
          });
      }
    } catch {
      // Ignore
    }
  }

  if (!hasMemberColumns && !name) {
    try {
      const memRes = await executePostgresSql<{
        display_name?: string | null;
        username?: string | null;
      }>(
        'SELECT display_name, username FROM public.members WHERE id = $1 LIMIT 1',
        [userId],
        platformEnv
      );
      const memRow = memRes.rows?.[0];
      if (memRow) {
        name = formatRecipientGreetingName({
          displayName: memRow.display_name,
          username: memRow.username
        });
      }
    } catch {
      // Ignore
    }
  }

  const value: RecipientContact = { email, name };
  if (email) {
    contactCache.set(userId, { value, expires: Date.now() + CACHE_TTL_MS });
  }
  return value;
}
