import { describe, expect, it } from 'vitest';
import { sanitizeComments, threadComments } from '../src/lib/comments';

describe('sanitizeComments created_at (B-039)', () => {
  it('turns pg Date timestamps into ISO strings so sorting works', () => {
    const rows = [
      { id: 'a', parent_id: null, created_at: new Date('2026-12-01T10:00:00Z') },
      { id: 'b', parent_id: null, created_at: new Date('2026-12-02T10:00:00Z') },
      { id: 'c', parent_id: 'a', created_at: '2026-12-03T10:00:00.000Z' }
    ];
    const out = sanitizeComments(rows);
    expect(out.map((c) => c.created_at)).toEqual([
      '2026-12-01T10:00:00.000Z',
      '2026-12-02T10:00:00.000Z',
      '2026-12-03T10:00:00.000Z'
    ]);
    expect(() => out.sort((x, y) => y.created_at.localeCompare(x.created_at))).not.toThrow();
    expect(() => threadComments(out)).not.toThrow();
  });
});
