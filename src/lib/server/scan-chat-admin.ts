import { executePostgresSql } from '$lib/server/postgres';

export const CHAT_LEADER_ROLES = ['OWNER', 'ADMIN', 'MANAGER'] as const;
export const VALID_WRITE_MODES = ['ALL', 'READ_ONLY', 'CUSTOM'] as const;
export type ChannelWriteMode = (typeof VALID_WRITE_MODES)[number];

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isScanLeaderRole(role: string | null | undefined): boolean {
  return CHAT_LEADER_ROLES.includes(String(role || '').toUpperCase() as any);
}

export function normalizeUuidArray(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out = new Set<string>();
  for (const v of values) {
    const s = String(v || '').trim();
    if (UUID_REGEX.test(s)) out.add(s);
  }
  return Array.from(out);
}

export function normalizeRoleArray(values: unknown, fallback: string[]): string[] {
  if (!Array.isArray(values) || values.length === 0) return [...fallback];
  const out = new Set<string>();
  for (const v of values) {
    const s = String(v || '').trim().toUpperCase();
    if (['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER'].includes(s)) out.add(s);
  }
  return out.size > 0 ? Array.from(out) : [...fallback];
}

export function normalizeWriteMode(raw: unknown): ChannelWriteMode {
  const val = String(raw || 'ALL').trim().toUpperCase();
  if (val === 'READ_ONLY' || val === 'CUSTOM') return val;
  return 'ALL';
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
  const res = await executePostgresSql<{ role: string }>(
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
  const existing = await executePostgresSql<{ slug: string }>(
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

export interface ChannelPermissionConfig {
  type?: string | null;
  inherit_category_permissions?: boolean | null;
  is_private?: boolean | null;
  allowed_roles?: string[] | null;
  allowed_position_ids?: string[] | null;
  allowed_user_ids?: string[] | null;
  denied_user_ids?: string[] | null;
  write_mode?: string | null;
  write_roles?: string[] | null;
  write_position_ids?: string[] | null;
  write_user_ids?: string[] | null;
  denied_write_user_ids?: string[] | null;
}

/**
 * Resolves effective Read + Write rules for a channel, inheriting its category's
 * permissions when `inherit_category_permissions !== false` and a category record is present.
 */
export function resolveEffectiveChannelPermissions(
  channel: ChannelPermissionConfig | null | undefined,
  category?: ChannelPermissionConfig | null
): ChannelPermissionConfig {
  if (!channel) return { is_private: false, write_mode: 'ALL' };
  const inherit = channel.inherit_category_permissions !== false && Boolean(category);
  const src = inherit && category ? category : channel;
  return {
    type: channel.type ?? 'CHAT',
    inherit_category_permissions: inherit,
    is_private: Boolean(src.is_private),
    allowed_roles: Array.isArray(src.allowed_roles) ? src.allowed_roles : ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER'],
    allowed_position_ids: normalizeUuidArray(src.allowed_position_ids),
    allowed_user_ids: normalizeUuidArray(src.allowed_user_ids),
    denied_user_ids: normalizeUuidArray(src.denied_user_ids),
    write_mode: normalizeWriteMode(src.write_mode),
    write_roles: Array.isArray(src.write_roles) ? src.write_roles : ['OWNER', 'ADMIN', 'MANAGER', 'UPLOADER', 'MEMBER'],
    write_position_ids: normalizeUuidArray(src.write_position_ids),
    write_user_ids: normalizeUuidArray(src.write_user_ids),
    denied_write_user_ids: normalizeUuidArray(src.denied_write_user_ids)
  };
}

/**
 * View permission check with strict precedence:
 * 1) Non-member -> false
 * 2) Scan OWNER / ADMIN / MANAGER -> true
 * 3) Explicit user block (`denied_user_ids`) -> false
 * 4) Explicit user exception (`allowed_user_ids`) -> true
 * 5) Public (`!is_private`) -> true
 * 6) Private: `allowed_roles` or `allowed_position_ids` match -> true, else false
 */
export function canUserAccessChannel(
  channel: ChannelPermissionConfig,
  callerRole: string | null | undefined,
  callerPositionIds: ReadonlySet<string> | string[] = [],
  callerUserId?: string | null
): boolean {
  const normalizedRole = String(callerRole || '').toUpperCase();
  if (!normalizedRole) return false;
  if (isScanLeaderRole(normalizedRole)) return true;

  const uid = callerUserId ? String(callerUserId) : '';
  if (uid && Array.isArray(channel?.denied_user_ids) && channel.denied_user_ids.map(String).includes(uid)) {
    return false;
  }
  if (uid && Array.isArray(channel?.allowed_user_ids) && channel.allowed_user_ids.map(String).includes(uid)) {
    return true;
  }

  if (!channel?.is_private) return true;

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

/**
 * Write permission check with strict precedence:
 * 1) Must have view access (`canUserAccessChannel`)
 * 2) Scan OWNER / ADMIN / MANAGER -> true
 * 3) Explicit user write block (`denied_write_user_ids`) -> false
 * 4) Explicit user write exception (`write_user_ids`) -> true
 * 5) Channel type ANNOUNCEMENT or write_mode READ_ONLY -> false
 * 6) write_mode CUSTOM -> `write_roles` or `write_position_ids` match
 * 7) Default write_mode ALL -> true
 */
export function canUserPostInChannel(
  channel: ChannelPermissionConfig,
  callerRole: string | null | undefined,
  callerPositionIds: ReadonlySet<string> | string[] = [],
  callerUserId?: string | null
): boolean {
  if (!canUserAccessChannel(channel, callerRole, callerPositionIds, callerUserId)) return false;
  const normalizedRole = String(callerRole || '').toUpperCase();
  if (isScanLeaderRole(normalizedRole)) return true;

  const uid = callerUserId ? String(callerUserId) : '';
  if (uid && Array.isArray(channel?.denied_write_user_ids) && channel.denied_write_user_ids.map(String).includes(uid)) {
    return false;
  }
  if (uid && Array.isArray(channel?.write_user_ids) && channel.write_user_ids.map(String).includes(uid)) {
    return true;
  }

  const upperType = String(channel?.type || 'CHAT').toUpperCase();
  const mode = normalizeWriteMode(channel?.write_mode);
  if (upperType === 'ANNOUNCEMENT' || upperType === 'ANNOUNCEMENTS' || mode === 'READ_ONLY') {
    return false;
  }
  if (mode === 'CUSTOM') {
    const writeRoles =
      Array.isArray(channel.write_roles) && channel.write_roles.length > 0
        ? channel.write_roles.map((r) => String(r).toUpperCase())
        : ['OWNER', 'ADMIN', 'MANAGER'];
    if (writeRoles.includes(normalizedRole)) return true;
    const writePos = Array.isArray(channel.write_position_ids) ? channel.write_position_ids : [];
    if (writePos.length === 0) return false;
    const posSet = callerPositionIds instanceof Set ? callerPositionIds : new Set(callerPositionIds);
    return writePos.some((pid) => posSet.has(String(pid)));
  }

  return true;
}

export async function ensureChatCategoryByName(
  scanId: string,
  rawName: string,
  actorId: string,
  platformEnv?: any
): Promise<{ id: string; name: string; display_order: number } | null> {
  const cleanName = rawName.trim().slice(0, 60);
  if (!cleanName || cleanName.toLowerCase() === 'sem categoria') return null;

  const found = await executePostgresSql<{ id: string; name: string; display_order: number }>(
    `SELECT id, name, display_order FROM public.scan_chat_categories
     WHERE scan_id = $1 AND lower(btrim(name)) = lower(btrim($2))
     LIMIT 1`,
    [scanId, cleanName],
    platformEnv
  );
  if (found.rows[0]) return found.rows[0];

  const orderRes = await executePostgresSql<{ next_order: number }>(
    `SELECT COALESCE(MAX(display_order), -10) + 10 AS next_order FROM public.scan_chat_categories WHERE scan_id = $1`,
    [scanId],
    platformEnv
  );
  const nextOrder = Number(orderRes.rows[0]?.next_order ?? 0);

  const inserted = await executePostgresSql<{ id: string; name: string; display_order: number }>(
    `INSERT INTO public.scan_chat_categories (scan_id, name, display_order, created_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (scan_id, lower(btrim(name))) DO UPDATE SET updated_at = now()
     RETURNING id, name, display_order`,
    [scanId, cleanName, nextOrder, actorId],
    platformEnv
  );
  return inserted.rows[0] || null;
}
