import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Reserved / unroutable TLDs and domains (RFC 2606 / RFC 6762) that must never
 * leave the application toward Brevo's production API.
 */
const UNROUTABLE_TLDS = ['.invalid', '.local', '.localhost', '.test', '.internal', '.arpa'] as const;
const EXAMPLE_DOMAINS = new Set(['example.com', 'example.net', 'example.org']);

const SYNTHETIC_DISPOSABLE_QA_PATTERNS = [
  /^qa[_-][a-z0-9_.-]+@euploading\.com$/i,
  /^qa[_-][a-z0-9_.-]+@mail\.tm$/i
];

const SYNTHETIC_QA_SUBJECT_MARKERS = [
  'qa closure',
  'lab audit scans p0',
  'qa owner '
];

const EXPLICIT_TEST_TAGS = new Set(['test', 'qa', 'qa-test', 'e2e', 'synthetic']);

export interface CapturedSinkEmail {
  at: string;
  toEmail: string;
  toName?: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  fromEmail: string;
  fromName: string;
  tags?: string[];
  customHeaders?: Record<string, string>;
  messageId: string;
}

const MAX_SINK_BUFFER = 250;
const capturedSinkEmails: CapturedSinkEmail[] = [];

function getEnv(platformEnv: any, key: string): string | undefined {
  const fromPlatform = platformEnv && typeof platformEnv[key] === 'string' ? platformEnv[key] : undefined;
  if (fromPlatform !== undefined && fromPlatform !== '') return fromPlatform;
  const fromProc = typeof process !== 'undefined' && process.env ? process.env[key] : undefined;
  return fromProc !== undefined && fromProc !== '' ? fromProc : undefined;
}

export function extractDomain(email: string): string {
  const at = String(email || '').trim().lastIndexOf('@');
  if (at < 0) return '';
  return String(email || '').trim().slice(at + 1).toLowerCase();
}

export function isUnroutableTestDomain(email: string): boolean {
  const normalized = String(email || '').trim().toLowerCase();
  const domain = extractDomain(normalized);
  if (!domain) return false;
  if (UNROUTABLE_TLDS.some((tld) => domain === tld.slice(1) || domain.endsWith(tld))) {
    return true;
  }
  return SYNTHETIC_DISPOSABLE_QA_PATTERNS.some((re) => re.test(normalized));
}

export function isExampleReservedDomain(email: string): boolean {
  const domain = extractDomain(email);
  if (!domain) return false;
  if (EXAMPLE_DOMAINS.has(domain)) return true;
  return domain.endsWith('.example.com') || domain.endsWith('.example.net') || domain.endsWith('.example.org');
}

export function isTestOrSyntheticPayload({
  toEmail,
  subject,
  tags,
  customHeaders
}: {
  toEmail: string;
  subject?: string;
  tags?: string[];
  customHeaders?: Record<string, string>;
}): boolean {
  if (isUnroutableTestDomain(toEmail)) return true;

  if (customHeaders) {
    const testHeader = customHeaders['X-Nox-Test-Email'] || customHeaders['x-nox-test-email'];
    if (testHeader) return true;
  }

  if (Array.isArray(tags) && tags.some((t) => EXPLICIT_TEST_TAGS.has(String(t || '').trim().toLowerCase()))) {
    return true;
  }

  const subjLower = String(subject || '').toLowerCase();
  if (subjLower && SYNTHETIC_QA_SUBJECT_MARKERS.some((m) => subjLower.includes(m))) {
    return true;
  }

  return false;
}

export function isBrevoSinkEnabled(platformEnv?: any): boolean {
  const transport = (getEnv(platformEnv, 'BREVO_TRANSPORT') || '').toLowerCase();
  const mode = (getEnv(platformEnv, 'NOX_EMAIL_MODE') || '').toLowerCase();
  const sinkFlag = getEnv(platformEnv, 'BREVO_SINK_MODE');
  const sinkUrl = getEnv(platformEnv, 'BREVO_SINK_URL');
  return transport === 'sink' || mode === 'sink' || sinkFlag === '1' || sinkFlag === 'true' || Boolean(sinkUrl);
}

export function getBrevoSinkUrl(platformEnv?: any): string | undefined {
  return getEnv(platformEnv, 'BREVO_SINK_URL');
}

export function isAutomatedTestRuntime(): boolean {
  if (typeof process === 'undefined' || !process.env) return false;
  return Boolean(
    process.env.VITEST ||
    process.env.NODE_ENV === 'test' ||
    process.env.PLAYWRIGHT_TEST_BASE_URL ||
    process.env.PW_TEST ||
    process.env.CI
  );
}

export function isFetchMocked(): boolean {
  const fn = globalThis.fetch as any;
  return typeof fn === 'function' && (Boolean(fn.mock) || fn.name === 'mockConstructor');
}

export function recordCapturedSinkEmail(entry: Omit<CapturedSinkEmail, 'at' | 'messageId'>, platformEnv?: any): CapturedSinkEmail {
  const full: CapturedSinkEmail = {
    ...entry,
    at: new Date().toISOString(),
    messageId: `local-sink-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  };
  capturedSinkEmails.push(full);
  if (capturedSinkEmails.length > MAX_SINK_BUFFER) {
    capturedSinkEmails.shift();
  }
  const capturePath = getEnv(platformEnv, 'BREVO_SINK_CAPTURE');
  if (capturePath) {
    try {
      mkdirSync(dirname(capturePath), { recursive: true });
      appendFileSync(capturePath, JSON.stringify(full) + '\n', 'utf8');
    } catch {
      // Best-effort file sink for external E2E processes
    }
  }
  return full;
}

export function getCapturedSinkEmails(): CapturedSinkEmail[] {
  return [...capturedSinkEmails];
}

export function clearCapturedSinkEmails(): void {
  capturedSinkEmails.length = 0;
}
