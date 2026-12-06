// Source state and error classification shared by the importer snapshot (summary counts) and the Fontes tab (list,
// filters), so a source is never counted in one bucket and listed in another.

export const BLOCKED_SOURCE_STATUSES = new Set(['UPSTREAM_BLOCKED', 'EXCLUDED_BY_POLICY', 'DISABLED', 'PAUSED']);

export type SourceState =
  | 'healthy'
  | 'degraded'
  | 'rateLimited'
  | 'recovering'
  | 'broken'
  | 'cooldown'
  | 'blocked'
  | 'unmeasured'
  | 'disabled';

export const SOURCE_STATE_LABELS: Record<SourceState, string> = {
  healthy: 'Saudável',
  degraded: 'Degradada',
  rateLimited: 'Degradada (429)',
  recovering: 'Em recuperação',
  broken: 'Indisponível temporariamente',
  cooldown: 'Em cooldown',
  blocked: 'Indisponível temporariamente',
  unmeasured: 'Sem medição',
  disabled: 'Desativada',
};

// Coherent 5-bucket UI taxonomy (keeps underlying state codes for fine diagnostics)
export const COHERENT_SOURCE_FILTERS: ReadonlyArray<{ key: string; label: string; states: SourceState[] }> = [
  { key: 'healthy', label: 'Saudáveis', states: ['healthy'] },
  { key: 'recovering', label: 'Em recuperação', states: ['recovering'] },
  { key: 'degraded', label: 'Degradadas', states: ['degraded', 'rateLimited'] },
  { key: 'cooldown', label: 'Em cooldown', states: ['cooldown'] },
  { key: 'unavailable', label: 'Indisponíveis temporariamente', states: ['broken', 'blocked', 'unmeasured'] },
];

// A source waiting on a deadline (its own COOLDOWN or a health cooldown) is never counted as operational.
export function classifyEnabledSource(row: any, nowMs: number): Exclude<SourceState, 'disabled'> {
  const deadline = cooldownDeadline(row);
  if (row.status === 'COOLDOWN' || row.recovery_stage === 'COOLING' || (deadline != null && deadline > nowMs)) return 'cooldown';
  if (row.status === 'PROBING' || row.health_state === 'RECOVERING' || row.recovery_stage === 'RAMP_1' || row.recovery_stage === 'RAMP_2') {
    return 'recovering';
  }
  if (BLOCKED_SOURCE_STATUSES.has(row.status)) return 'blocked';
  switch (row.health_state) {
    case 'HEALTHY':
      return 'healthy';
    case 'DEGRADED':
      return 'degraded';
    case 'RATE_LIMITED':
      return 'rateLimited';
    case 'RECOVERING':
      return 'recovering';
    case 'BROKEN':
      return 'broken';
    case 'DISABLED':
      return 'blocked';
    default:
      return 'unmeasured';
  }
}

export function cooldownDeadline(row: any): number | null {
  const until = [row.cooldown_until, row.source_cooldown_until].map((v) => (v ? Date.parse(v) : NaN)).filter((v) => !Number.isNaN(v));
  return until.length ? Math.max(...until) : null;
}

export function sourceState(row: any, nowMs: number): SourceState {
  return row.enabled === true ? classifyEnabledSource(row, nowMs) : 'disabled';
}

export type SourceErrorKind = 'rate_limit' | 'forbidden' | 'server' | 'not_found' | 'timeout' | 'network' | 'other';

const ERROR_LABELS: Record<SourceErrorKind, string> = {
  rate_limit: 'Limite de requisições (429)',
  forbidden: 'Acesso bloqueado (403)',
  server: 'Erro no servidor da fonte (5xx)',
  not_found: 'Não encontrado (404)',
  timeout: 'Tempo esgotado',
  network: 'Falha de rede',
  other: 'Outro erro',
};

// Importer errors are free text ('HTTP 403 from …', 'PAGE_HTTP_403', 'API_BLOCK', 'fetch failed', …).
export function classifySourceError(message: string | null | undefined): { kind: SourceErrorKind; label: string } | null {
  const m = String(message || '').trim();
  if (!m) return null;
  const kind: SourceErrorKind = /(?<!\d)429(?!\d)|RATE_?LIMIT|too many requests/i.test(m)
    ? 'rate_limit'
    : /(?<!\d)403(?!\d)|forbidden|API_BLOCK|cloudflare|captcha/i.test(m)
      ? 'forbidden'
      : /(?<!\d)5\d\d(?!\d)|bad gateway|service unavailable/i.test(m)
        ? 'server'
        : /(?<!\d)404(?!\d)|not found/i.test(m)
          ? 'not_found'
          : /timeout|timed out|aborted/i.test(m)
            ? 'timeout'
            : /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(m)
              ? 'network'
              : 'other';
  return { kind, label: ERROR_LABELS[kind] };
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return null;
  }
};

// A last error pointing at another domain usually means the source moved (new URL) or redirects elsewhere.
export function errorHostMismatch(baseUrl: string | null | undefined, lastError: string | null | undefined): string | null {
  const base = baseUrl ? hostOf(baseUrl) : null;
  const errUrl = String(lastError || '').match(/https?:\/\/[^\s"')]+/)?.[0];
  const errHost = errUrl ? hostOf(errUrl) : null;
  if (!base || !errHost) return null;
  const same = errHost === base || errHost.endsWith('.' + base) || base.endsWith('.' + errHost);
  return same ? null : errHost;
}
