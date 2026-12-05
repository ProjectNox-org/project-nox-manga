import { describe, expect, it } from 'vitest';
import { errorKind, retryBlocker, unsafeReason } from '../src/lib/importer-errors';

const now = Date.parse('2026-12-04T04:00:00Z');
const later = '2026-12-04T05:00:00Z';
const earlier = '2026-12-04T03:00:00Z';

describe('Importer V3 retry rules (M14)', () => {
  it('never replays what the Importer itself never wakes (unknown upload outcome, number collisions)', () => {
    expect(unsafeReason('UPLOAD_OUTCOME_UNKNOWN:123')).toBe('UPLOAD_OUTCOME_UNKNOWN');
    expect(retryBlocker({ state: 'BLOCKED', reason: 'UPLOAD_OUTCOME_UNKNOWN:9' }, null, now)).toMatch(/duplicar páginas/);
    expect(retryBlocker({ state: 'BLOCKED', reason: 'CHAPTER_NUMBER_COLLISION_REQUIRES_READER_MIGRATION' }, null, now)).toMatch(/correção manual/);
  });

  it('respects a rate limit and a waiting source', () => {
    expect(retryBlocker({ state: 'RETRY_WAIT', reason: 'SOURCE_RATE_LIMITED', next_run_at: later }, null, now)).toMatch(/429/);
    expect(retryBlocker({ state: 'RETRY_WAIT', reason: 'HTTP 429 from https://x', next_run_at: later }, null, now)).toMatch(/429/);
    expect(retryBlocker({ state: 'BLOCKED', reason: 'MAX_ATTEMPTS_EXHAUSTED' }, later, now)).toMatch(/aba Fontes/);
  });

  it('refuses a task that is not in error, or whose retry is already due', () => {
    expect(retryBlocker({ state: 'DONE' }, null, now)).toMatch(/não está em erro/);
    expect(retryBlocker({ state: 'READY' }, null, now)).toMatch(/não está em erro/);
    expect(retryBlocker({ state: 'RETRY_WAIT', reason: 'fetch failed', next_run_at: earlier }, null, now)).toMatch(/já está liberada/);
  });

  it('allows ordinary failures, and an expired source wait does not block', () => {
    expect(retryBlocker({ state: 'RETRY_WAIT', reason: 'fetch failed', next_run_at: later }, null, now)).toBeNull();
    expect(retryBlocker({ state: 'BLOCKED', reason: 'MAX_ATTEMPTS_EXHAUSTED' }, earlier, now)).toBeNull();
    expect(retryBlocker({ state: 'BLOCKED', reason: 'PAGE_HTTP_404' }, null, now)).toBeNull();
  });

  it('classifies kinds', () => {
    expect(errorKind({ state: 'RETRY_WAIT', reason: 'SOURCE_RATE_LIMITED' })).toBe('limite');
    expect(errorKind({ state: 'BLOCKED', reason: 'PAGE_HTTP_404' })).toBe('permanente');
    expect(errorKind({ state: 'RETRY_WAIT', reason: 'fetch failed' })).toBe('transitorio');
  });
});
