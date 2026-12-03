import { executeYugabyteSql } from '$lib/server/yugabyte';

export const CHAT_LEADER_ROLES = ['OWNER', 'ADMIN', 'MANAGER'] as const;

export function isScanLeaderRole(role: string | null | undefined): boolean {
  return CHAT_LEADER_ROLES.includes(String(role || '').toUpperCase() as any);
}

/**
 * Verifies leadership explicitly within the given Scan (`OWNER`, `ADMIN`, `MANAGER`).
 * Never grants access based on global site roles (e.g., global MODERATOR/ADMIN without Scan leadership).
 */
export async function assertScanChatManager(
  scanId: string,
  userId: string,
  platformEnv?: any
): Promise<{ role: string } | null> {
  if (!scanId || !userId) return null;
  const res = await executeYugabyteSql<{ role: string }>(
    `SELECT role FROM public.scan_members
     WHERE scan_id = $1
       AND user_id = $2
       AND role IN ('OWNER', 'ADMIN', 'MANAGER')
       AND COALESCE(hidden_by_admin, false) = false
     LIMIT 1`,
    [scanId, userId],
    platformEnv
  );
  return res.rows[0] || null;
}

export function slugifyChannelName(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export async function resolveUniqueChannelSlug(
  scanId: string,
  name: string,
  platformEnv?: any,
  excludeChannelId?: string
): Promise<string> {
  const base = slugifyChannelName(name) || `canal-${Date.now()}`;
  const params: any[] = excludeChannelId ? [scanId, `${base}%`, excludeChannelId] : [scanId, `${base}%`];
  const whereExclude = excludeChannelId ? ' AND id <> $3' : '';
  const existing = await executeYugabyteSql<{ slug: string }>(
    `SELECT slug FROM public.scan_channels WHERE scan_id = $1 AND slug LIKE $2${whereExclude}`,
    params,
    platformEnv
  );
  const taken = new Set(existing.rows.map((r) => String(r.slug)));
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) suffix++;
  return `${base}-${suffix}`;
}

export function canUserAccessChannel(
  channel: {
    is_private?: boolean | null;
    allowed_roles?: string[] | null;
    allowed_position_ids?: string[] | null;
  },
  callerRole: string | null | undefined,
  callerPositionIds: ReadonlySet<string> | string[] = []
): boolean {
  if (!channel?.is_private) return true;
  const normalizedRole = String(callerRole || '').toUpperCase();
  if (!normalizedRole) return false;
  if (isScanLeaderRole(normalizedRole)) return true;

  const allowedRoles =
    Array.isArray(channel.allowed_roles) && channel.allowed_roles.length > 0
      ? channel.allowed_roles.map((r) => String(r).toUpperCase())
      : ['OWNER', 'ADMIN', 'MANAGER'];
  if (allowedRoles.includes(normalizedRole)) return true;

  const allowedPos = Array.isArray(channel.allowed_position_ids) ? channel.allowed_position_ids : [];
  if (allowedPos.length === 0) return false;
  const posSet = callerPositionIds instanceof Set ? callerPositionIds : new Set(callerPositionIds);
  return allowedPos.some((pid) => posSet.has(String(pid)));
}

export async function ensureChatCategoryByName(
  scanId: string,
  rawName: string,
  actorId: string,
  platformEnv?: any
): Promise<{ id: string; name: string; display_order: number } | null> {
  const cleanName = rawName.trim().slice(0, 60);
  if (!cleanName || cleanName.toLowerCase() === 'sem categoria') return null;

  const found = await executeYugabyteSql<{ id: string; name: string; display_order: number }>(
    `SELECT id, name, display_order FROM public.scan_chat_categories
     WHERE scan_id = $1 AND lower(btrim(name)) = lower(btrim($2))
     LIMIT 1`,
    [scanId, cleanName],
    platformEnv
  );
  if (found.rows[0]) return found.rows[0];

  const orderRes = await executeYugabyteSql<{ next_order: number }>(
    `SELECT COALESCE(MAX(display_order), -10) + 10 AS next_order FROM public.scan_chat_categories WHERE scan_id = $1`,
    [scanId],
    platformEnv
  );
  const nextOrder = Number(orderRes.rows[0]?.next_order ?? 0);

  const inserted = await executeYugabyteSql<{ id: string; name: string; display_order: number }>(
    `INSERT INTO public.scan_chat_categories (scan_id, name, display_order, created_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (scan_id, lower(btrim(name))) DO UPDATE SET updated_at = now()
     RETURNING id, name, display_order`,
    [scanId, cleanName, nextOrder, actorId],
    platformEnv
  );
  return inserted.rows[0] || null;
}
