const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const ALLOWED_SCAN_PREPOSITIONS = ['de', 'da', 'do'] as const;
export type ScanPreposition = (typeof ALLOWED_SCAN_PREPOSITIONS)[number];

export const SCAN_LOGO_MAX_BYTES = 5 * 1024 * 1024;
export const SCAN_BANNER_MAX_BYTES = 10 * 1024 * 1024;
export const ALLOWED_SCAN_MEDIA_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif'
] as const;

export function isValidMediaUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function isScanSettingsRole(role: string | null | undefined, globalRole?: string | null): boolean {
  if (globalRole === 'ADMIN') return true;
  return ['OWNER', 'ADMIN', 'MANAGER'].includes(String(role || '').toUpperCase());
}

export function normalizeDisplayPreposition(raw: unknown): ScanPreposition {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return (ALLOWED_SCAN_PREPOSITIONS as readonly string[]).includes(clean)
    ? (clean as ScanPreposition)
    : 'de';
}

/**
 * Validates optional http/https URLs (website, discord, fluxer links).
 * Rejects javascript:, data:, file:, embedded credentials, and malformed hosts.
 */
export function validateSafeHttpUrl(
  rawUrl: string | null | undefined,
  label: string
): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: true, value: '' };

  if (trimmed.length > 255) {
    return { ok: false, message: `${label} deve ter no máximo 255 caracteres.` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: `${label} precisa ser uma URL válida começando com https:// ou http://.` };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, message: `${label} aceita apenas URLs http:// ou https://.` };
  }

  if (!parsed.hostname || !parsed.hostname.includes('.') || parsed.username || parsed.password) {
    return { ok: false, message: `${label} possui formato ou host inválido.` };
  }

  return { ok: true, value: trimmed };
}

/**
 * Validates optional Fluxer channel/URL input. Accepts valid http(s) URLs or safe handles (@channel),
 * blocking dangerous schemes like javascript: or data:.
 */
export function validateSafeFluxerInput(
  rawValue: string | null | undefined
): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.length > 255) {
    return { ok: false, message: 'Canal Fluxer deve ter no máximo 255 caracteres.' };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return validateSafeHttpUrl(trimmed, 'Canal Fluxer');
  }
  if (!/^@?[a-zA-Z0-9._/-]{2,120}$/.test(trimmed)) {
    return {
      ok: false,
      message: 'Canal Fluxer inválido. Use uma URL https:// válida ou um identificador como @canal.'
    };
  }
  return { ok: true, value: trimmed };
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === '[::1]'
  ) {
    return true;
  }

  // IPv4 literals in private/loopback/link-local ranges (RFC 1918, 127/8, 169.254/16, 100.64/10)
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

/**
 * Validates Discord / Fluxer webhook URLs against SSRF and invalid schemes.
 */
export function validateScanWebhookUrl(
  rawUrl: string | null | undefined,
  platform: string
): { ok: true; value: string } | { ok: false; message: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, message: 'A URL do webhook é obrigatória.' };
  }
  if (trimmed.length > 500) {
    return { ok: false, message: 'A URL do webhook excede o limite de 500 caracteres.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'URL do webhook inválida. Informe um endereço completo com https://.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, message: 'A URL do webhook deve usar HTTPS por segurança.' };
  }

  if (parsed.username || parsed.password || !parsed.hostname || isPrivateOrLocalHostname(parsed.hostname)) {
    return { ok: false, message: 'Host de webhook inválido ou não permitido.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (platform === 'DISCORD') {
    const validDiscordHost =
      host === 'discord.com' ||
      host === 'ptb.discord.com' ||
      host === 'canary.discord.com' ||
      host === 'discordapp.com';
    if (!validDiscordHost || !parsed.pathname.startsWith('/api/webhooks/')) {
      return {
        ok: false,
        message: 'Informe uma URL oficial de webhook do Discord (https://discord.com/api/webhooks/...).'
      };
    }
  } else if (platform === 'FLUXER') {
    if (!host.includes('.')) {
      return { ok: false, message: 'Informe uma URL HTTPS válida para o webhook do Fluxer.' };
    }
  } else {
    return { ok: false, message: 'Plataforma de webhook não suportada.' };
  }

  return { ok: true, value: trimmed };
}

/**
 * Escapes CSV fields safely (including formula-injection neutralization).
 */
export function formatCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}
