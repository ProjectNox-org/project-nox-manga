import { describe, expect, it } from 'vitest';
import { visitorKey } from '../src/lib/server/visitor';

const jar = (vid?: string) => {
  const store = new Map<string, string>(vid ? [['nox-vid', vid]] : []);
  return { get: (k: string) => store.get(k), set: (k: string, v: string) => void store.set(k, v), store } as any;
};
const USER = '11111111-1111-4111-8111-111111111111';

describe('visitorKey', () => {
  it('keys signed-in users by their id', () => {
    expect(visitorKey(USER, jar())).toBe(USER);
  });
  it('a forged nox-vid equal to a user id never maps to that user', () => {
    expect(visitorKey(undefined, jar(USER))).toBe(`anon:${USER}`);
  });
  it('mints a cookie for new visitors only when asked', () => {
    const c = jar();
    expect(visitorKey(undefined, c, false)).toBeUndefined();
    expect(visitorKey(undefined, c)).toMatch(/^anon:[0-9a-f-]{36}$/);
    expect(c.store.get('nox-vid')).toBeTruthy();
    expect(visitorKey(undefined, jar('not-a-uuid'), false)).toBeUndefined();
  });
});
