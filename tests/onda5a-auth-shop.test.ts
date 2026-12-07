import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

process.env.AUTH_SECRET = 'onda5a-auth-shop-unit-test-secret-32chars';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn()
}));

vi.mock('$lib/server/postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/postgres')>();
  return {
    ...actual,
    executePostgresSql: mocks.executePostgresSql
  };
});

import { authenticateWithPostgres, parseLoginIdentifier } from '../src/lib/server/postgres-auth';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('parseLoginIdentifier (Onda 5A)', () => {
  it('classifies emails, @handles, and plain handles accurately', () => {
    expect(parseLoginIdentifier('  Reader@Example.COM  ')).toEqual({
      kind: 'email',
      email: 'reader@example.com',
      rateSubject: 'reader@example.com'
    });
    expect(parseLoginIdentifier(' @Reader_01 ')).toEqual({
      kind: 'handle',
      handle: 'reader_01',
      rateSubject: '@reader_01'
    });
    expect(parseLoginIdentifier('Reader_01')).toEqual({
      kind: 'handle',
      handle: 'reader_01',
      rateSubject: '@reader_01'
    });
  });

  it('rejects display names with spaces, special characters, or too-short inputs', () => {
    expect(parseLoginIdentifier('João da Silva').kind).toBe('invalid');
    expect(parseLoginIdentifier('ab').kind).toBe('invalid');
    expect(parseLoginIdentifier('@@alice').kind).toBe('invalid');
    expect(parseLoginIdentifier('').kind).toBe('invalid');
  });
});

describe('authenticateWithPostgres identifier routing', () => {
  it('queries members.username (never display_name) for @handle and plain handle', async () => {
    mocks.executePostgresSql.mockResolvedValueOnce({ rows: [] });
    await authenticateWithPostgres('@Alice_99', '1234567');
    const [sql, params] = mocks.executePostgresSql.mock.calls[0];
    expect(sql).toContain('FROM public.members m');
    expect(sql).toContain('LOWER(m.username) = LOWER($1)');
    expect(sql).not.toContain('display_name');
    expect(params).toEqual(['alice_99', '1234567']);
  });

  it('rejects display-name-like strings without touching SQL', async () => {
    const res = await authenticateWithPostgres('Alice Display Name', '1234567');
    expect(res.success).toBe(false);
    expect(res.error?.message).not.toContain('10 caracteres');
    expect(mocks.executePostgresSql).not.toHaveBeenCalled();
  });
});

describe('Public Shop search bar contract (Onda 5A)', () => {
  const lojaSrc = readFileSync('src/routes/loja/+page.svelte', 'utf8');

  it('includes normalized name search, clear button, and combined empty state reset', () => {
    expect(lojaSrc).toContain('bind:value={searchQuery}');
    expect(lojaSrc).toContain('normalizeSearchText');
    expect(lojaSrc).toContain('aria-label="Limpar busca"');
    expect(lojaSrc).toContain('Limpar busca e filtros');
  });
});
