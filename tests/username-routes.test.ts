import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ sql: vi.fn() }));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: state.sql,
  withYugabyteReadSession: async (_env: any, fn: (env: any) => Promise<any>) => fn(_env)
}));
vi.mock('$lib/server/reading-history', () => ({ enrichReadingRowsWithCatalog: vi.fn(async (rows: any) => rows) }));
vi.mock('$lib/levels', () => ({ NOX_TITLES: {} }));
vi.mock('$lib/scans', () => ({
  formatScanRoleTitle: () => '',
  formatScanBadgeText: () => '',
  getScanPreposition: () => ''
}));

const member = {
  id: 'u1',
  username: 'current',
  display_name: 'Current',
  bio: null,
  xp: 0,
  avatar_id: null,
  banner_id: null,
  equipped_banner_id: null,
  avatar_frame_id: null,
  name_color: null,
  equipped_title_id: null,
  equipped_badge_id: null,
  privacy_show_achievements: true,
  privacy_show_cosmetics: true,
  privacy_show_favorites: true,
  privacy_show_reading_history: true,
  privacy_show_scans: true,
  privacy_scan_mode: 'public',
  admin_hide_scan_badges: false,
  avatar_crop: null,
  banner_crop: null,
  created_at: '2026-01-01T00:00:00.000Z'
};

function routeSql(kind: 'alias' | 'live') {
  state.sql.mockImplementation(async (sql: string) => {
    if (/FROM public\.members\s+WHERE LOWER\(username\)/i.test(sql)) return { rows: kind === 'live' ? [member] : [] };
    if (/FROM public\.members WHERE id = \$1 LIMIT 1/i.test(sql)) return { rows: [member] };
    if (/FROM public\.member_username_history/i.test(sql)) return { rows: kind === 'alias' ? [{ user_id: 'u1' }] : [] };
    return { rows: [] };
  });
}

async function loadProfile(username: string, locals: any = {}) {
  const { load } = await import('../src/routes/u/[username]/+page.server');
  const setHeaders = vi.fn();
  await load({ locals, params: { username }, platform: { env: {} }, setHeaders });
  return setHeaders;
}

async function checkUsername(raw: string, locals: any, history: any) {
  state.sql.mockImplementation(async (sql: string) => {
    if (/FROM members WHERE LOWER\(username\)/i.test(sql)) return { rows: [] };
    if (/FROM public\.member_username_history/i.test(sql)) return { rows: history ? [history] : [] };
    return { rows: [] };
  });
  const { GET } = await import('../src/routes/api/auth/check-username/+server');
  const response = await GET({
    url: new URL(`https://projectnox.test/api/auth/check-username?username=${raw}`),
    locals,
    platform: { env: {} }
  });
  return { status: response.status, body: await response.json() };
}

beforeEach(() => state.sql.mockReset());

describe('profile alias cache policy', () => {
  it('serves an alias with one exact private no-store header', async () => {
    routeSql('alias');
    const setHeaders = await loadProfile('oldname');
    expect(setHeaders).toHaveBeenCalledTimes(1);
    expect(setHeaders).toHaveBeenCalledWith({ 'cache-control': 'private, no-store' });
  });

  it('keeps the public policy for anonymous live profiles', async () => {
    routeSql('live');
    const setHeaders = await loadProfile('current');
    expect(setHeaders).toHaveBeenCalledTimes(1);
    expect(setHeaders).toHaveBeenCalledWith({
      'cache-control': 'public, max-age=30, s-maxage=60, stale-while-revalidate=120'
    });
  });

  it('keeps the private policy for signed-in viewers of live profiles', async () => {
    routeSql('live');
    const setHeaders = await loadProfile('current', { user: { id: 'viewer' } });
    expect(setHeaders).toHaveBeenCalledTimes(1);
    expect(setHeaders).toHaveBeenCalledWith({
      'cache-control': 'private, no-cache, no-store, must-revalidate'
    });
  });
});

describe('check-username reservation messages', () => {
  const until = '2026-06-02T12:00:00.000Z';

  it('explains a consumed self-recovery instead of calling it another owner', async () => {
    const { body } = await checkUsername('oldname', { user: { id: 'u1' } }, {
      user_id: 'u1',
      reserved_until: until,
      reclaimed_at: '2026-06-01T11:00:00.000Z'
    });
    expect(body.available).toBe(false);
    expect(body.reason).toContain('já usou a recuperação deste @handle');
    expect(body.reason).not.toContain('dono anterior');
  });

  it('offers an unspent own reservation as recoverable', async () => {
    const { body } = await checkUsername('oldname', { user: { id: 'u1' } }, {
      user_id: 'u1',
      reserved_until: until,
      reclaimed_at: null
    });
    expect(body).toMatchObject({ available: true, recoverable: true });
  });

  it('keeps a previous owner reservation closed to third parties', async () => {
    const { body } = await checkUsername('oldname', { user: { id: 'u2' } }, {
      user_id: 'u1',
      reserved_until: until,
      reclaimed_at: null
    });
    expect(body.available).toBe(false);
    expect(body.reason).toContain('dono anterior');
  });
});
