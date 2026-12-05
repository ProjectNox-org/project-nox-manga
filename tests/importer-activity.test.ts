import { describe, expect, it } from 'vitest';
import { activityParams, toCsv } from '../src/lib/importer-activity';

const q = (s: string) => activityParams(new URLSearchParams(s)) as any;

describe('importer activity filters (M13)', () => {
  it('validates window, status, chapter and cursor', () => {
    expect(q('').janela).toBe('1h');
    expect(q('janela=5m').interval).toBe('5 minutes');
    expect(q('janela=2h').error).toBeTruthy();
    expect(q('status=hack').error).toBeTruthy();
    expect(q('capitulo=12,5').capitulo).toBe('12.5');
    expect(q('capitulo=1;drop').error).toBeTruthy();
    expect(q('depois=x|y').error).toBeTruthy();
    const ok = q('depois=2026-12-03T00:20:59.265832-03:00|9f74ab8d-2402-4c25-a317-2c43c700afef&ordem=asc');
    expect([ok.cursorAt, ok.asc]).toEqual(['2026-12-03T00:20:59.265832-03:00', true]);
  });
  it('takes % and _ in the work search literally', () => {
    expect(q('obra=100%_x').obraLike).toBe('%100\\%\\_x%');
  });
  it('writes CSV without formula injection', () => {
    const csv = toCsv([{ updated_at: '2026-12-03', status: 'erro', work_title: '=HYPERLINK("x")', reason: 'a"b', attempts: 2 }]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain('"a""b"');
    expect(csv.startsWith('﻿horario,status')).toBe(true);
  });
});
