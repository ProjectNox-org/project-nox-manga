import { describe, it, expect } from 'vitest';
import { memberFilterSql } from '../src/lib/server/members-admin';

describe('M26 memberFilterSql', () => {
  it('matches an exact UUID only by id', () => {
    const p: any[] = [];
    expect(memberFilterSql(p, ' 10000000-0000-4000-8000-0000000000A6 ')).toBe(' AND m.id = $1::uuid');
    expect(p).toEqual(['10000000-0000-4000-8000-0000000000a6']);
  });
  it('escapes LIKE wildcards in name search and ignores empty input', () => {
    const p: any[] = ['x'];
    expect(memberFilterSql(p, '50%_a\\b')).toContain('$2');
    expect(p[1]).toBe('%50\\%\\_a\\\\b%');
    expect(memberFilterSql([], '   ')).toBe('');
  });
});
