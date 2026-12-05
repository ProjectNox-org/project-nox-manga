import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const dir = 'yugabyte/migrations';
const latestDef = (fn: string) => {
  const file = readdirSync(dir).sort().filter((f) => readFileSync(`${dir}/${f}`, 'utf8').includes(`FUNCTION public.${fn}(`)).at(-1)!;
  const sql = readFileSync(`${dir}/${file}`, 'utf8');
  const start = sql.lastIndexOf(`FUNCTION public.${fn}(`);
  return sql.slice(start, sql.indexOf('$function$', sql.indexOf('$function$', start) + 1));
};

// A non-member's role is NULL and NULL NOT IN (...) is NULL, which skips the RAISE.
describe('scan role guards treat non-members as forbidden', () => {
  it.each(['pin_scan_chapter_note_ysql', 'admin_override_scan_stage_ysql'])('%s', (fn) => {
    const def = latestDef(fn);
    expect(def).toMatch(/IF COALESCE\(v_\w*role, ''\) NOT IN \('OWNER', 'ADMIN'\)/);
    expect(def).not.toMatch(/IF v_\w*role NOT IN/);
  });
});
