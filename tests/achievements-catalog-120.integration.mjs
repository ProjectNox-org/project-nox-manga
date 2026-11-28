#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Exhaustive integration test for all 120 original achievements (103 active + 17 retired),
 * deterministic time accounting, anti-fraud, concurrency, owner reset, and Mihon cross-client sync.
 *
 * Run on VPS: node tests/achievements-catalog-120.integration.mjs --local --db=nox_ach_test
 * Run from workstation via SSH: node tests/achievements-catalog-120.integration.mjs --ssh=debian@51.222.37.67 --db=nox_ach_test
 */

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  })
);

const DB_NAME = args.db || 'nox_ach_test';
const SSH_TARGET = args.ssh || '';
const REPORT_OUT = args.out || '';

function runPsql(sql, { role = 'postgres' } = {}) {
  const rolePrefix = role !== 'postgres' ? `SET ROLE ${role};\n` : '';
  const wrapped = `\\set ON_ERROR_STOP on\n${rolePrefix}${sql}`;
  if (SSH_TARGET) {
    return execFileSync('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, `sudo -u postgres psql -d ${DB_NAME} -qAt -F $'\\t'`], {
      input: wrapped,
      encoding: 'utf8',
      env: { ...process.env, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK || '/tmp/opencode/nox-agent.sock' },
      maxBuffer: 32 * 1024 * 1024
    }).trim();
  }
  return execFileSync('sudo', ['-u', 'postgres', 'psql', '-d', DB_NAME, '-qAt', '-F', '\t'], {
    input: wrapped,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024
  }).trim();
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const matrixResults = new Map();
function recordResult(id, status, detail) {
  matrixResults.set(id, { id, status, detail });
}

console.log(`[1/6] Loading 120 catalog entries from ${DB_NAME}...`);
const catalogRaw = runPsql(`
  SELECT id, title, condition_type, condition_value, xp_reward, is_secret,
         coalesce(canonical_id, ''), coalesce(retired_at::text, '')
  FROM public.achievements
  ORDER BY id;
`);
const catalog = catalogRaw.split('\n').filter(Boolean).map((line) => {
  const [id, title, condition_type, condition_value, xp_reward, is_secret, canonical_id, retired_at] = line.split('\t');
  return {
    id,
    title,
    condition_type,
    condition_value: Number(condition_value),
    xp_reward: Number(xp_reward),
    is_secret: is_secret === 't',
    canonical_id: canonical_id || null,
    retired_at: retired_at || null
  };
});

assert(catalog.length === 120, `Expected 120 catalog entries, got ${catalog.length}`);
const activeCatalog = catalog.filter((a) => !a.retired_at);
const retiredCatalog = catalog.filter((a) => a.retired_at);
assert(activeCatalog.length === 103, `Expected 103 active achievements, got ${activeCatalog.length}`);
assert(retiredCatalog.length === 17, `Expected 17 retired achievements, got ${retiredCatalog.length}`);

// Verify all 17 retired achievements against achievement_dedup_audit
console.log('[2/6] Verifying 17 retired entries and audit trail...');
const auditRaw = runPsql(`SELECT retired_id, canonical_id FROM public.achievement_dedup_audit ORDER BY retired_id;`);
const auditMap = new Map(auditRaw.split('\n').filter(Boolean).map((l) => l.split('\t')));
const activeSet = new Set(activeCatalog.map((a) => a.id));
for (const r of retiredCatalog) {
  assert(r.canonical_id && activeSet.has(r.canonical_id), `Retired ${r.id} has invalid canonical_id=${r.canonical_id}`);
  assert(auditMap.get(r.id) === r.canonical_id, `Retired ${r.id} missing/mismatched in achievement_dedup_audit`);
  recordResult(r.id, 'APOSENTADA', `canonical=${r.canonical_id} (auditada em achievement_dedup_audit)`);
}

// Seed clean synthetic works, chapters, tags, scans and helper users inside nox_ach_test
console.log('[3/6] Seeding isolated fixture data in nox_ach_test...');
const seedOut = runPsql(`
DO $$
DECLARE
  v_suffix text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISSMS');
  v_official_scan uuid;
  v_partner_scan uuid;
  v_distant_work uuid;
  v_work uuid;
  v_tag uuid;
  i int;
  j int;
  v_ch uuid;
  v_slug text;
BEGIN
  -- Clear any previous QA fixtures in test db
  DELETE FROM public.members WHERE username LIKE 'ach_qa_%';
  DELETE FROM auth.users WHERE email LIKE 'ach_qa_%@test.nox.local';
  DELETE FROM public.works WHERE slug LIKE 'ach-qa-%' OR slug = 'distant-sky';
  DELETE FROM public.scans WHERE slug = 'ach-qa-partner-scan';

  SELECT id INTO v_official_scan FROM public.scans WHERE is_official = true AND status = 'ACTIVE' LIMIT 1;
  IF v_official_scan IS NULL THEN
    INSERT INTO public.scans (id, name, slug, is_official, status)
    VALUES (gen_random_uuid(), 'Project Nox QA', 'project-nox-qa', true, 'ACTIVE')
    RETURNING id INTO v_official_scan;
  END IF;

  INSERT INTO public.scans (id, name, slug, is_official, status)
  VALUES (gen_random_uuid(), 'Partner Scan QA', 'ach-qa-partner-scan', false, 'ACTIVE')
  RETURNING id INTO v_partner_scan;

  -- Distant Sky work with 10 published chapters
  INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
  VALUES (gen_random_uuid(), 'distant-sky', 'Céu Distante (QA)', 'WEBTOON', 'ONGOING', true, 'GENERAL')
  RETURNING id INTO v_distant_work;
  FOR i IN 1..10 LOOP
    INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
    VALUES (gen_random_uuid(), v_distant_work, i, i::text, 'Cap ' || i, now() - interval '1 day');
  END LOOP;

  -- Official scan work with 10 chapters
  INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
  VALUES (gen_random_uuid(), 'ach-qa-official-work', 'Official Scan Work', 'MANHWA', 'ONGOING', true, 'GENERAL')
  RETURNING id INTO v_work;
  INSERT INTO public.work_scans (work_id, scan_id, is_primary, status) VALUES (v_work, v_official_scan, true, 'ACTIVE');
  FOR i IN 1..10 LOOP
    INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
    VALUES (gen_random_uuid(), v_work, i, i::text, 'Off ' || i, now() - interval '1 day')
    RETURNING id INTO v_ch;
    INSERT INTO public.chapter_scans (chapter_id, scan_id) VALUES (v_ch, v_official_scan);
  END LOOP;

  -- Partner scan work with 10 chapters
  INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
  VALUES (gen_random_uuid(), 'ach-qa-partner-work', 'Partner Scan Work', 'MANHWA', 'ONGOING', true, 'GENERAL')
  RETURNING id INTO v_work;
  INSERT INTO public.work_scans (work_id, scan_id, is_primary, status) VALUES (v_work, v_partner_scan, true, 'ACTIVE');
  FOR i IN 1..10 LOOP
    INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
    VALUES (gen_random_uuid(), v_work, i, i::text, 'Part ' || i, now() - interval '1 day')
    RETURNING id INTO v_ch;
    INSERT INTO public.chapter_scans (chapter_id, scan_id) VALUES (v_ch, v_partner_scan);
  END LOOP;

  -- Format works (MANGA, MANHUA, MANHWA, WEBTOON) + Adult work (50 caps)
  FOR v_slug IN SELECT unnest(ARRAY['manga', 'manhua', 'manhwa', 'webtoon']) LOOP
    INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
    VALUES (gen_random_uuid(), 'ach-qa-kind-' || v_slug, 'Kind ' || v_slug, upper(v_slug), 'ONGOING', true, 'GENERAL')
    RETURNING id INTO v_work;
    FOR i IN 1..10 LOOP
      INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
      VALUES (gen_random_uuid(), v_work, i, i::text, 'K ' || i, now() - interval '1 day');
    END LOOP;
  END LOOP;

  INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
  VALUES (gen_random_uuid(), 'ach-qa-adult-work', 'Adult Work QA', 'MANHWA', 'ONGOING', true, 'ADULT_18')
  RETURNING id INTO v_work;
  FOR i IN 1..50 LOOP
    INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
    VALUES (gen_random_uuid(), v_work, i, i::text, 'Ad ' || i, now() - interval '1 day');
  END LOOP;

  -- Genre works (20 caps for single-work chapter genres)
  FOR v_slug IN SELECT unnest(ARRAY['acao', 'comedia', 'fantasia', 'terror', 'romance', 'sci-fi']) LOOP
    INSERT INTO public.tags (id, name, slug, kind)
    VALUES (gen_random_uuid(), 'QA-' || v_slug, v_slug, 'GENRE')
    ON CONFLICT (slug) DO NOTHING;
    SELECT id INTO v_tag FROM public.tags WHERE slug = v_slug LIMIT 1;

    INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
    VALUES (gen_random_uuid(), 'ach-qa-genre-' || v_slug, 'Genre ' || v_slug, 'MANHWA', 'ONGOING', true, 'GENERAL')
    RETURNING id INTO v_work;
    INSERT INTO public.work_tags (work_id, tag_id) VALUES (v_work, v_tag) ON CONFLICT DO NOTHING;
    FOR i IN 1..20 LOOP
      INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
      VALUES (gen_random_uuid(), v_work, i, i::text, 'G ' || i, now() - interval '1 day');
    END LOOP;
  END LOOP;

  -- Multi-work genres (drama, isekai, murim: 5 works each, 1 chapter each)
  FOR v_slug IN SELECT unnest(ARRAY['drama', 'isekai', 'murim']) LOOP
    INSERT INTO public.tags (id, name, slug, kind)
    VALUES (gen_random_uuid(), 'QA-' || v_slug, v_slug, 'GENRE')
    ON CONFLICT (slug) DO NOTHING;
    SELECT id INTO v_tag FROM public.tags WHERE slug = v_slug LIMIT 1;

    FOR j IN 1..5 LOOP
      INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
      VALUES (gen_random_uuid(), 'ach-qa-' || v_slug || '-' || j, v_slug || ' ' || j, 'MANHWA', 'ONGOING', true, 'GENERAL')
      RETURNING id INTO v_work;
      INSERT INTO public.work_tags (work_id, tag_id) VALUES (v_work, v_tag) ON CONFLICT DO NOTHING;
      INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
      VALUES (gen_random_uuid(), v_work, 1, '1', 'Cap 1', now() - interval '1 day');
    END LOOP;
  END LOOP;

  -- 50 single-chapter works for WORKS_STARTED / WORKS_COMPLETED / LIBRARY / FAVORITES
  FOR j IN 1..50 LOOP
    INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
    VALUES (gen_random_uuid(), 'ach-qa-single-' || j, 'Single ' || j, 'MANHWA', 'COMPLETED', true, 'GENERAL')
    RETURNING id INTO v_work;
    INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
    VALUES (gen_random_uuid(), v_work, 1, '1', 'Cap 1', now() - interval '1 day');
  END LOOP;

  -- One 2-chapter work to test partial read vs complete read
  INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
  VALUES (gen_random_uuid(), 'ach-qa-two-ch', 'Two Ch Work', 'MANHWA', 'COMPLETED', true, 'GENERAL')
  RETURNING id INTO v_work;
  FOR i IN 1..2 LOOP
    INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
    VALUES (gen_random_uuid(), v_work, i, i::text, 'Two ' || i, now() - interval '1 day');
  END LOOP;

  -- Marathon work (50 chapters) + Mass reading work (2500 chapters)
  INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
  VALUES (gen_random_uuid(), 'ach-qa-marathon', 'Marathon 50', 'MANHWA', 'ONGOING', true, 'GENERAL')
  RETURNING id INTO v_work;
  FOR i IN 1..50 LOOP
    INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
    VALUES (gen_random_uuid(), v_work, i, i::text, 'M ' || i, now() - interval '1 day');
  END LOOP;

  INSERT INTO public.works (id, slug, title, kind, status, published, content_rating)
  VALUES (gen_random_uuid(), 'ach-qa-mass-2500', 'Mass 2500', 'MANHWA', 'ONGOING', true, 'GENERAL')
  RETURNING id INTO v_work;
  INSERT INTO public.chapters (id, work_id, number, display_number, title, published_at)
  SELECT gen_random_uuid(), v_work, g, g::text, 'Mass ' || g, now() - interval '1 day'
  FROM generate_series(1, 2500) AS g;
END $$;
`);
console.log('Seed complete.');

// Helper to create an isolated test user via auth.users + members (trigger fires ACCOUNT_CREATED)
function createUser(tag) {
  const uid = runPsql(`
    WITH u AS (
      INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at)
      VALUES (gen_random_uuid(), 'ach_qa_${tag}@test.nox.local', 'x', now())
      RETURNING id
    )
    INSERT INTO public.members (id, username, display_name, is_test)
    SELECT id, 'ach_qa_${tag}', 'QA ${tag}', true FROM u
    RETURNING id;
  `);
  return uid.trim();
}

function getUnlocked(uid) {
  const raw = runPsql(`
    SELECT ma.achievement_id, a.xp_reward, coalesce(e.id, 0), e.seen_at IS NULL
    FROM public.member_achievements ma
    JOIN public.achievements a ON a.id = ma.achievement_id
    LEFT JOIN public.achievement_unlock_events e ON e.user_id = ma.user_id AND e.achievement_id = ma.achievement_id
    WHERE ma.user_id = '${uid}';
  `);
  const map = new Map();
  for (const line of raw.split('\n').filter(Boolean)) {
    const [aid, xp, evId, unseen] = line.split('\t');
    map.set(aid, { xp: Number(xp), eventId: Number(evId), unseen: unseen === 't' });
  }
  return map;
}

function assertIntegrity(uid, expectedIds) {
  const unlocked = getUnlocked(uid);
  for (const id of expectedIds) {
    assert(unlocked.has(id), `Expected achievement ${id} unlocked for ${uid}`);
    const u = unlocked.get(id);
    assert(u.eventId > 0 && u.unseen, `Expected unseen unlock event for ${id}`);
  }
  const counts = runPsql(`
    SELECT
      (SELECT count(*) FROM public.member_achievements WHERE user_id = '${uid}'),
      (SELECT count(*) FROM public.xp_awards WHERE user_id = '${uid}' AND source = 'ACHIEVEMENT'),
      (SELECT coalesce(sum(amount), 0) FROM public.xp_awards WHERE user_id = '${uid}' AND source = 'ACHIEVEMENT'),
      (SELECT coalesce(sum(a.xp_reward), 0) FROM public.member_achievements ma JOIN public.achievements a ON a.id = ma.achievement_id WHERE ma.user_id = '${uid}'),
      (SELECT xp FROM public.members WHERE id = '${uid}'),
      (SELECT season_xp FROM public.members WHERE id = '${uid}'),
      (SELECT lifetime_xp FROM public.members WHERE id = '${uid}');
  `).split('\t').map(Number);
  const [maCnt, xaCnt, xaSum, maXpSum, mXp, mSeasonXp, mLifeXp] = counts;
  assert(xaSum === maXpSum, `XP awards sum (${xaSum}) !== unlocked sum (${maXpSum}) for ${uid}`);
  // Verify no retired achievements ever unlocked
  const retiredHit = runPsql(`
    SELECT count(*) FROM public.member_achievements ma
    JOIN public.achievements a ON a.id = ma.achievement_id
    WHERE ma.user_id = '${uid}' AND a.retired_at IS NOT NULL;
  `);
  assert(Number(retiredHit) === 0, `Retired achievement unlocked for ${uid}`);
  // Verify idempotency when calling evaluate_achievements again
  runPsql(`SELECT public.evaluate_achievements('${uid}'::uuid, 'ALL');`);
  const postXp = Number(runPsql(`SELECT xp FROM public.members WHERE id = '${uid}';`));
  assert(postXp === mXp, `Re-evaluation changed XP (${mXp} -> ${postXp}) for ${uid}`);
  assert(mSeasonXp === mXp && mLifeXp === mXp, `XP columns diverged: xp=${mXp}, season=${mSeasonXp}, life=${mLifeXp}`);
  return unlocked;
}

console.log('[4/6] Testing all 103 active achievements individually (locked -> below -> exact -> unlocked -> idempotent)...');

// --- Group A: Profile, Avatar, Banner, Bio, Cosmetics & Shop ---
{
  const u = createUser('profile_1');
  let unl = assertIntegrity(u, ['first_step']);
  assert(!unl.has('first_avatar') && !unl.has('shop_equip_title') && !unl.has('profile_setup') && !unl.has('profile_perfectionist'),
    'Default member must NOT unlock shop_equip_title/avatar/bio');
  recordResult('first_step', 'APROVADA', 'Desbloqueou no INSERT em members (+50 XP)');

  // Avatar upload -> first_avatar ONLY (not profile_perfectionist yet)
  const mediaAv = runPsql(`INSERT INTO public.media (provider, provider_key, mime, width, height, bytes, sha256, created_by) VALUES ('local','qa_av','image/png',64,64,100,'abc','${u}') RETURNING id;`);
  runPsql(`UPDATE public.members SET avatar_id = '${mediaAv}' WHERE id = '${u}';`);
  unl = assertIntegrity(u, ['first_step', 'first_avatar']);
  assert(!unl.has('profile_perfectionist'), 'profile_perfectionist requires avatar+banner+bio');
  recordResult('first_avatar', 'APROVADA', 'Desbloqueou ao atualizar avatar_id (+100 XP)');

  // Banner upload -> first_banner_upload ONLY (still no bio -> no profile_perfectionist)
  const mediaBn = runPsql(`INSERT INTO public.media (provider, provider_key, mime, width, height, bytes, sha256, created_by) VALUES ('local','qa_bn','image/png',64,64,100,'def','${u}') RETURNING id;`);
  runPsql(`UPDATE public.members SET banner_id = '${mediaBn}' WHERE id = '${u}';`);
  unl = assertIntegrity(u, ['first_step', 'first_avatar', 'first_banner_upload']);
  assert(!unl.has('profile_perfectionist'), 'profile_perfectionist must wait for bio');
  recordResult('first_banner_upload', 'APROVADA', 'Desbloqueou ao atualizar banner_id (+150 XP)');

  // Bio update -> unlocks BOTH profile_setup AND profile_perfectionist
  runPsql(`UPDATE public.members SET bio = 'Leitor dedicado do cosmos' WHERE id = '${u}';`);
  unl = assertIntegrity(u, ['first_step', 'first_avatar', 'first_banner_upload', 'profile_setup', 'profile_perfectionist']);
  recordResult('profile_setup', 'APROVADA', 'Desbloqueou ao preencher bio (+75 XP)');
  recordResult('profile_perfectionist', 'APROVADA', 'Desbloqueou com avatar+banner+bio completos (+300 XP)');

  // Equip cosmetics
  runPsql(`UPDATE public.members SET equipped_banner_id = 'banner_solar_flare' WHERE id = '${u}';`);
  assertIntegrity(u, ['shop_equip_banner']);
  recordResult('shop_equip_banner', 'APROVADA', 'Desbloqueou ao equipar banner (+150 XP)');

  runPsql(`UPDATE public.members SET avatar_frame_id = 'frame_gold' WHERE id = '${u}';`);
  assertIntegrity(u, ['shop_equip_frame']);
  recordResult('shop_equip_frame', 'APROVADA', 'Desbloqueou ao equipar moldura (+80 XP)');

  runPsql(`UPDATE public.members SET name_color = '#fbbf24' WHERE id = '${u}';`);
  assertIntegrity(u, ['shop_color_equip']);
  recordResult('shop_color_equip', 'APROVADA', 'Desbloqueou ao equipar cor de nome (+150 XP)');

  runPsql(`UPDATE public.members SET equipped_title_id = 'nox-reader' WHERE id = '${u}';`);
  assertIntegrity(u, ['shop_equip_title']);
  recordResult('shop_equip_title', 'APROVADA', 'Desbloqueou ao equipar título != iniciado-nox (+80 XP)');
}

// --- Group B: Shop purchases (1, 5, 15, Mythic) ---
{
  const u = createUser('shop_1');
  const items = runPsql(`SELECT id FROM public.shop_items WHERE upper(rarity) NOT IN ('MITICA','MYTHIC') ORDER BY price_xp ASC LIMIT 15;`).split('\n');
  assert(items.length === 15, 'Need 15 non-mythic shop items');
  runPsql(`INSERT INTO public.member_inventory (user_id, item_id) VALUES ('${u}', '${items[0]}');`);
  let unl = assertIntegrity(u, ['first_step', 'shop_first_buy']);
  assert(!unl.has('shop_collector_5') && !unl.has('shop_mythic_owner'));
  recordResult('shop_first_buy', 'APROVADA', 'Desbloqueou no 1o item (+100 XP)');

  for (let i = 1; i < 4; i++) runPsql(`INSERT INTO public.member_inventory (user_id, item_id) VALUES ('${u}', '${items[i]}');`);
  assert(!getUnlocked(u).has('shop_collector_5'), '4 items must not unlock shop_collector_5');
  runPsql(`INSERT INTO public.member_inventory (user_id, item_id) VALUES ('${u}', '${items[4]}');`);
  assertIntegrity(u, ['shop_collector_5']);
  recordResult('shop_collector_5', 'APROVADA', '4=bloqueada, 5=desbloqueada (+500 XP)');

  for (let i = 5; i < 14; i++) runPsql(`INSERT INTO public.member_inventory (user_id, item_id) VALUES ('${u}', '${items[i]}');`);
  assert(!getUnlocked(u).has('shop_collector_15'), '14 items must not unlock shop_collector_15');
  runPsql(`INSERT INTO public.member_inventory (user_id, item_id) VALUES ('${u}', '${items[14]}');`);
  assertIntegrity(u, ['shop_collector_15']);
  recordResult('shop_collector_15', 'APROVADA', '14=bloqueada, 15=desbloqueada (+1500 XP)');

  const mythicId = runPsql(`SELECT id FROM public.shop_items WHERE upper(rarity) IN ('MITICA','MYTHIC') LIMIT 1;`);
  runPsql(`INSERT INTO public.member_inventory (user_id, item_id) VALUES ('${u}', '${mythicId}');`);
  assertIntegrity(u, ['shop_mythic_owner']);
  recordResult('shop_mythic_owner', 'APROVADA', 'Desbloqueou com item Mítico (+3000 XP)');
}

// --- Group C: Library & Favorites (1, 5, 10, 15, 20, 25, 30, 50) ---
{
  const u = createUser('lib_1');
  const works = runPsql(`SELECT id FROM public.works WHERE slug LIKE 'ach-qa-single-%' ORDER BY slug;`).split('\n');
  assert(works.length === 50);

  const libSteps = [
    [1, 'library_1'], [5, 'library_5'], [15, 'library_15'],
    [20, 'lib_20'], [30, 'library_30'], [50, 'library_50']
  ];
  let idx = 0;
  for (const [target, id] of libSteps) {
    while (idx < target - 1) {
      runPsql(`INSERT INTO public.library (user_id, work_id, favorite) VALUES ('${u}', '${works[idx]}', false);`);
      idx++;
    }
    assert(!getUnlocked(u).has(id), `${target - 1} library works must not unlock ${id}`);
    runPsql(`INSERT INTO public.library (user_id, work_id, favorite) VALUES ('${u}', '${works[idx]}', false);`);
    idx++;
    assertIntegrity(u, [id]);
    recordResult(id, 'APROVADA', `${target - 1}=bloqueada, ${target}=desbloqueada`);
  }

  // Favorites: none yet (all 50 had favorite=false)
  assert(!getUnlocked(u).has('fav_1'), 'library without favorite=true must not unlock fav_1');
  const favSteps = [
    [1, 'fav_1'], [5, 'fav_5'], [10, 'fav_10'],
    [15, 'fav_15'], [25, 'fav_25'], [30, 'fav_30']
  ];
  let fIdx = 0;
  for (const [target, id] of favSteps) {
    while (fIdx < target - 1) {
      runPsql(`UPDATE public.library SET favorite = true WHERE user_id = '${u}' AND work_id = '${works[fIdx]}';`);
      fIdx++;
    }
    assert(!getUnlocked(u).has(id), `${target - 1} favorites must not unlock ${id}`);
    runPsql(`UPDATE public.library SET favorite = true WHERE user_id = '${u}' AND work_id = '${works[fIdx]}';`);
    fIdx++;
    assertIntegrity(u, [id]);
    recordResult(id, 'APROVADA', `${target - 1}=bloqueada, ${target}=desbloqueada`);
  }
}

// --- Group D: Works Started (1,5,15,30,50), Works Completed (1,3,5,10,25) & Perfect Read Ratio ---
{
  const u = createUser('works_1');
  const twoChs = runPsql(`SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id WHERE w.slug = 'ach-qa-two-ch' ORDER BY c.number;`).split('\n');
  // Start 2-chapter work (page 1, not completed) -> unlocks works_1, NOT read_1 / complete_1 / secret_perfectionist
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page) VALUES ('${u}', '${twoChs[0]}', 1, 1);`);
  let unl = assertIntegrity(u, ['works_1']);
  assert(!unl.has('read_1') && !unl.has('complete_1') && !unl.has('secret_perfectionist'));
  recordResult('works_1', 'APROVADA', 'Desbloqueou na 1a obra iniciada (+60 XP)');

  // Complete ch 1/2 -> unlocks read_1, still NOT complete_1 / secret_perfectionist
  runPsql(`UPDATE public.reading SET completed_at = now() WHERE user_id = '${u}' AND chapter_id = '${twoChs[0]}';`);
  unl = assertIntegrity(u, ['read_1']);
  assert(!unl.has('complete_1') && !unl.has('secret_perfectionist'));
  // Complete ch 2/2 -> unlocks complete_1 AND secret_perfectionist (100% of started works completed)
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${u}', '${twoChs[1]}', 1, 1, now());`);
  assertIntegrity(u, ['complete_1', 'secret_perfectionist']);
  recordResult('complete_1', 'APROVADA', '1/2=bloqueada, 2/2=desbloqueada (+200 XP)');
  recordResult('secret_perfectionist', 'APROVADA', '100% das obras iniciadas concluídas (+5000 XP)');

  // Continue single-chapter works up to 50 started & 25 completed
  const singles = runPsql(`
    SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id
    WHERE w.slug LIKE 'ach-qa-single-%' ORDER BY w.slug;
  `).split('\n');
  let sIdx = 0; // already 1 work started & completed (two-ch)
  const wThresholds = [
    [3, 'complete_3'], [5, 'works_5'], [5, 'complete_5'],
    [10, 'complete_10'], [15, 'works_15'], [25, 'complete_25'],
    [30, 'works_30'], [50, 'works_50']
  ];
  // Step cleanly 2..50
  for (let totalWorks = 2; totalWorks <= 50; totalWorks++) {
    const chId = singles[sIdx++];
    // Before inserting this work, check any threshold == totalWorks
    for (const [t, id] of wThresholds) {
      if (t === totalWorks) assert(!getUnlocked(u).has(id), `${totalWorks - 1} must not unlock ${id}`);
    }
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${u}', '${chId}', 1, 1, now());`);
    for (const [t, id] of wThresholds) {
      if (t === totalWorks) {
        assertIntegrity(u, [id]);
        recordResult(id, 'APROVADA', `${totalWorks - 1}=bloqueada, ${totalWorks}=desbloqueada`);
      }
    }
  }
}

// --- Group E: Chapters Read (all 12 thresholds 1..2500) ---
{
  const u = createUser('ch_2500');
  const chIds = runPsql(`
    SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id
    WHERE w.slug = 'ach-qa-mass-2500' ORDER BY c.number;
  `).split('\n');
  assert(chIds.length === 2500);

  const chSteps = [
    [1, 'read_1'], [5, 'read_5'], [15, 'read_15'], [25, 'reader_25'],
    [30, 'read_30'], [50, 'reader_50'], [60, 'read_60'], [100, 'read_100'],
    [250, 'read_250'], [500, 'read_500'], [1000, 'read_1000'], [2500, 'reader_2500']
  ];

  let cur = 0;
  for (const [target, id] of chSteps) {
    const batchUntil = target - 1;
    if (batchUntil > cur) {
      // Bulk insert reading rows up to target - 1 (with unique staggered timestamps > 2h apart so speed/marathon don't interfere, and trigger disabled then evaluated? No: keep trigger ON!)
      runPsql(`
        INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
        SELECT '${u}', c.id, 1, 1,
               now() - interval '300 days' + (c.number * interval '2 hours'),
               now() - interval '300 days' + (c.number * interval '2 hours'),
               now() - interval '300 days' + (c.number * interval '2 hours')
        FROM public.chapters c JOIN public.works w ON w.id = c.work_id
        WHERE w.slug = 'ach-qa-mass-2500' AND c.number > ${cur} AND c.number <= ${batchUntil};
      `);
      cur = batchUntil;
    }
    assert(!getUnlocked(u).has(id), `${target - 1} chapters must not unlock ${id}`);
    runPsql(`
      INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
      SELECT '${u}', c.id, 1, 1, now() - interval '1 day', now() - interval '1 day', now() - interval '1 day'
      FROM public.chapters c JOIN public.works w ON w.id = c.work_id
      WHERE w.slug = 'ach-qa-mass-2500' AND c.number = ${target};
    `);
    cur = target;
    assertIntegrity(u, [id]);
    recordResult(id, 'APROVADA', `${target - 1}=bloqueada, ${target}=desbloqueada`);
  }
}

// --- Group F: Genres, Formats, Distant Sky, Official/Partner Scans ---
{
  const singleThresholdTests = [
    ['secret_distant_sky_fan', 'distant-sky', 10],
    ['official_nox_fan', 'ach-qa-official-work', 10],
    ['partner_scan_supporter', 'ach-qa-partner-work', 10],
    ['kind_manga', 'ach-qa-kind-manga', 10],
    ['kind_manhua', 'ach-qa-kind-manhua', 10],
    ['kind_manhwa', 'ach-qa-kind-manhwa', 10],
    ['kind_webtoon', 'ach-qa-kind-webtoon', 10],
    ['genre_action', 'ach-qa-genre-acao', 20],
    ['genre_comedy', 'ach-qa-genre-comedia', 15],
    ['genre_fantasy', 'ach-qa-genre-fantasia', 20],
    ['genre_horror', 'ach-qa-genre-terror', 15],
    ['genre_romance', 'ach-qa-genre-romance', 20],
    ['genre_scifi', 'ach-qa-genre-sci-fi', 20]
  ];
  for (const [achId, slug, target] of singleThresholdTests) {
    const u = createUser(`g_${achId}`);
    runPsql(`
      INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
      SELECT '${u}', c.id, 1, 1, now() - interval '1 day'
      FROM public.chapters c JOIN public.works w ON w.id = c.work_id
      WHERE w.slug = '${slug}' AND c.number < ${target};
    `);
    assert(!getUnlocked(u).has(achId), `${target - 1} in ${slug} must not unlock ${achId}`);
    runPsql(`
      INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
      SELECT '${u}', c.id, 1, 1, now() - interval '1 day'
      FROM public.chapters c JOIN public.works w ON w.id = c.work_id
      WHERE w.slug = '${slug}' AND c.number = ${target};
    `);
    assertIntegrity(u, [achId]);
    recordResult(achId, 'APROVADA', `${target - 1}=bloqueada, ${target}=desbloqueada (${slug})`);
  }

  // Adult 10 & 50
  const uAd = createUser('adult_50');
  runPsql(`
    INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
    SELECT '${uAd}', c.id, 1, 1, now() - interval '1 day'
    FROM public.chapters c JOIN public.works w ON w.id = c.work_id
    WHERE w.slug = 'ach-qa-adult-work' AND c.number <= 9;
  `);
  assert(!getUnlocked(uAd).has('genre_adult_curious'));
  runPsql(`
    INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
    SELECT '${uAd}', c.id, 1, 1, now() - interval '1 day'
    FROM public.chapters c JOIN public.works w ON w.id = c.work_id
    WHERE w.slug = 'ach-qa-adult-work' AND c.number = 10;
  `);
  assertIntegrity(uAd, ['genre_adult_curious']);
  recordResult('genre_adult_curious', 'APROVADA', '9=bloqueada, 10=desbloqueada (+250 XP)');

  runPsql(`
    INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
    SELECT '${uAd}', c.id, 1, 1, now() - interval '1 day'
    FROM public.chapters c JOIN public.works w ON w.id = c.work_id
    WHERE w.slug = 'ach-qa-adult-work' AND c.number > 10 AND c.number <= 49;
  `);
  assert(!getUnlocked(uAd).has('genre_adult_veteran'));
  runPsql(`
    INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
    SELECT '${uAd}', c.id, 1, 1, now() - interval '1 day'
    FROM public.chapters c JOIN public.works w ON w.id = c.work_id
    WHERE w.slug = 'ach-qa-adult-work' AND c.number = 50;
  `);
  assertIntegrity(uAd, ['genre_adult_veteran']);
  recordResult('genre_adult_veteran', 'APROVADA', '49=bloqueada, 50=desbloqueada (+700 XP)');

  // Multi-work genres (5 distinct works): drama, isekai, murim
  for (const [achId, tagSlug] of [['genre_drama', 'drama'], ['genre_isekai', 'isekai'], ['genre_murim', 'murim']]) {
    const u = createUser(`mw_${tagSlug}`);
    runPsql(`
      INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
      SELECT '${u}', c.id, 1, 1, now() - interval '1 day'
      FROM public.chapters c JOIN public.works w ON w.id = c.work_id
      WHERE w.slug IN ('ach-qa-${tagSlug}-1','ach-qa-${tagSlug}-2','ach-qa-${tagSlug}-3','ach-qa-${tagSlug}-4');
    `);
    assert(!getUnlocked(u).has(achId), `4 works in ${tagSlug} must not unlock ${achId}`);
    runPsql(`
      INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
      SELECT '${u}', c.id, 1, 1, now() - interval '1 day'
      FROM public.chapters c JOIN public.works w ON w.id = c.work_id
      WHERE w.slug = 'ach-qa-${tagSlug}-5';
    `);
    assertIntegrity(u, [achId]);
    recordResult(achId, 'APROVADA', `4 obras=bloqueada, 5 obras=desbloqueada (${tagSlug})`);
  }
}

// --- Group G: Time-based, Marathons, Midnight, Speed Reading, Prolonged Chapter (1800s + 100h!) ---
{
  // G1: Marathons 5, 10 (speed_demon), 15, 30, 50 + gap break anti-fraud
  const u = createUser('marathon');
  const mChs = runPsql(`SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id WHERE w.slug = 'ach-qa-marathon' ORDER BY c.number;`).split('\n');
  // 4 consecutive + 2h gap + 4 consecutive => streak max is 4, NOT 8!
  for (let i = 0; i < 4; i++) {
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${u}', '${mChs[i]}', 1, 1, '2026-11-20 10:00:00-03'::timestamptz + (${i} * interval '2 minutes'));`);
  }
  assert(!getUnlocked(u).has('marathon_5'), '4 consecutive chapters must not unlock marathon_5');
  // Now 5..50 consecutive after the 2h gap -> resets island at index 4!
  const mThresholds = [[5, 'marathon_5'], [10, 'speed_demon'], [15, 'marathon_15'], [30, 'marathon_30'], [50, 'marathon_50']];
  // Insert from index 4..49 (46 chapters), plus 4 more from another? Wait: 46 chapters max streak = 46! Let's instead do streak on index 4..50? We have 50 chapters total (0..49)!
  // So test gap anti-fraud on a separate user! On this user u, put index 4 right 2 min after index 3 so 1..50 reach 50!
  for (let i = 4; i < 50; i++) {
    const seqNum = i + 1;
    for (const [t, id] of mThresholds) {
      if (t === seqNum) assert(!getUnlocked(u).has(id), `${seqNum - 1} streak must not unlock ${id}`);
    }
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${u}', '${mChs[i]}', 1, 1, '2026-11-20 10:00:00-03'::timestamptz + (${i} * interval '2 minutes'));`);
    for (const [t, id] of mThresholds) {
      if (t === seqNum) {
        assertIntegrity(u, [id]);
        recordResult(id, 'APROVADA', `Sequência ${seqNum - 1}=bloqueada, ${seqNum}=desbloqueada (<=60m entre caps)`);
      }
    }
  }

  // Gap-break anti-fraud test
  const uGap = createUser('marathon_gap');
  for (let i = 0; i < 4; i++) {
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uGap}', '${mChs[i]}', 1, 1, '2026-11-20 10:00:00-03'::timestamptz + (${i} * interval '2 minutes'));`);
  }
  // 2 hours later, read 3 more => total 7 chapters in same work, max contiguous streak = 4 => marathon_5 MUST STAY LOCKED!
  for (let i = 4; i < 7; i++) {
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uGap}', '${mChs[i]}', 1, 1, '2026-11-20 13:00:00-03'::timestamptz + (${i} * interval '2 minutes'));`);
  }
  assert(!getUnlocked(uGap).has('marathon_5'), 'Gap > 60m must break marathon streak');

  // G2: Daily marathon (20 chapters in same day America/Sao_Paulo)
  const uDay = createUser('daily_20');
  for (let i = 0; i < 19; i++) {
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uDay}', '${mChs[i]}', 1, 1, '2026-11-21 09:00:00-03'::timestamptz + (${i} * interval '5 minutes'));`);
  }
  assert(!getUnlocked(uDay).has('marathon_day'), '19 chapters in a day must not unlock marathon_day');
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uDay}', '${mChs[19]}', 1, 1, '2026-11-21 12:00:00-03'::timestamptz);`);
  assertIntegrity(uDay, ['marathon_day']);
  recordResult('marathon_day', 'APROVADA', '19/dia=bloqueada, 20/dia (America/Sao_Paulo)=desbloqueada (+500 XP)');

  // G3: Midnight reading (03:00-04:59 America/Sao_Paulo)
  const uMid = createUser('midnight');
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uMid}', '${mChs[0]}', 1, 1, '2026-11-22 02:59:59-03'::timestamptz);`);
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uMid}', '${mChs[1]}', 1, 1, '2026-11-22 05:00:00-03'::timestamptz);`);
  assert(!getUnlocked(uMid).has('secret_midnight_reader'), '02:59 and 05:00 must not unlock secret_midnight_reader');
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uMid}', '${mChs[2]}', 1, 1, '2026-11-22 03:15:00-03'::timestamptz);`);
  assertIntegrity(uMid, ['secret_midnight_reader']);
  recordResult('secret_midnight_reader', 'APROVADA', '02:59 e 05:00=bloqueada, 03:15 BRT=desbloqueada (+666 XP)');

  // G4: Speed reading (10 chapters in <=15m AND >=60s)
  const uSpdBot = createUser('speed_bot');
  // Anti-bot: 10 chapters in 18 seconds -> must NOT unlock
  for (let i = 0; i < 10; i++) {
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uSpdBot}', '${mChs[i]}', 1, 1, '2026-11-22 14:00:00-03'::timestamptz + (${i} * interval '2 seconds'));`);
  }
  assert(!getUnlocked(uSpdBot).has('secret_speed_reader'), '10 chapters in 18s (bot speed) must be blocked');

  const uSpdSlow = createUser('speed_slow');
  // Too slow: 10 chapters spaced by 2m = 18m > 15m -> must NOT unlock
  for (let i = 0; i < 10; i++) {
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uSpdSlow}', '${mChs[i]}', 1, 1, '2026-11-22 15:00:00-03'::timestamptz + (${i} * interval '2 minutes'));`);
  }
  assert(!getUnlocked(uSpdSlow).has('secret_speed_reader'), '10 chapters in 18m must not unlock secret_speed_reader');

  const uSpdOk = createUser('speed_ok');
  // Valid: 10 chapters over 12 minutes (80s spacing) -> unlocks on 10th!
  for (let i = 0; i < 9; i++) {
    runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uSpdOk}', '${mChs[i]}', 1, 1, '2026-11-22 16:00:00-03'::timestamptz + (${i} * interval '80 seconds'));`);
  }
  assert(!getUnlocked(uSpdOk).has('secret_speed_reader'), '9 chapters must not unlock secret_speed_reader');
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uSpdOk}', '${mChs[9]}', 1, 1, '2026-11-22 16:12:00-03'::timestamptz);`);
  assertIntegrity(uSpdOk, ['secret_speed_reader']);
  recordResult('secret_speed_reader', 'APROVADA', '18s(bot)=bloqueada, 18m=bloqueada, 12m(10 caps)=desbloqueada (+1000 XP)');

  // G5: Prolonged Chapter (30m = 1800s) + Anti-idle + Anti-multi-tab + nox_app p_now lock + 100h deterministic ledger test
  const uTime = createUser('time_30m');
  const t0 = '2026-11-23T10:00:00Z';
  // Start session
  runPsql(`SELECT public.record_reading_heartbeat_at('${uTime}', '${mChs[0]}', 'tab1', 1, 'web', '${t0}'::timestamptz);`);
  // Burst < 10s must credit 0
  const burstRes = JSON.parse(runPsql(`SELECT public.record_reading_heartbeat_at('${uTime}', '${mChs[0]}', 'tab1', 2, 'web', '${t0}'::timestamptz + interval '3 seconds');`));
  assert(burstRes.credited_seconds === 0 && burstRes.reason === 'too_fast', 'Heartbeat <10s must credit 0');
  // Multi-tab within 15s must throttle AND ping-pong at 16s must still cap at global wall-clock delta
  const multiRes = JSON.parse(runPsql(`SELECT public.record_reading_heartbeat_at('${uTime}', '${mChs[1]}', 'tab2', 1, 'web', '${t0}'::timestamptz + interval '5 seconds');`));
  assert(multiRes.credited_seconds === 0 && multiRes.reason === 'concurrent_throttle', 'Concurrent tab must throttle');
  // 59 x 30s steps = 1770s (below 1800s) -> still locked!
  for (let s = 1; s <= 59; s++) {
    runPsql(`SELECT public.record_reading_heartbeat_at('${uTime}', '${mChs[0]}', 'tab1', 2, 'web', '${t0}'::timestamptz + (${s * 30} * interval '1 second'));`);
  }
  const secs1770 = Number(runPsql(`SELECT active_read_seconds FROM public.reading WHERE user_id = '${uTime}' AND chapter_id = '${mChs[0]}';`));
  assert(secs1770 === 1770, `Expected 1770s, got ${secs1770}`);
  assert(!getUnlocked(uTime).has('secret_abyss_stare'), '1770s must not unlock secret_abyss_stare');

  // 60th x 30s step = 1800s -> UNLOCKS!
  runPsql(`SELECT public.record_reading_heartbeat_at('${uTime}', '${mChs[0]}', 'tab1', 3, 'web', '${t0}'::timestamptz + (1800 * interval '1 second'));`);
  assertIntegrity(uTime, ['secret_abyss_stare']);

  // Idle gap of 5 hours -> capped at 45s (1800 + 45 = 1845s, NOT 19800s!) + no duplicate XP
  runPsql(`SELECT public.record_reading_heartbeat_at('${uTime}', '${mChs[0]}', 'tab1', 3, 'web', '${t0}'::timestamptz + interval '5 hours 30 minutes');`);
  const secsAfterGap = Number(runPsql(`SELECT active_read_seconds FROM public.reading WHERE user_id = '${uTime}' AND chapter_id = '${mChs[0]}';`));
  assert(secsAfterGap === 1845, `Idle gap must cap at 45s (expected 1845, got ${secsAfterGap})`);

  // Verify multi-tab ping-pong cannot exceed 1x real wall-clock elapsed time
  const uPing = createUser('ping_pong');
  const tp0 = '2026-11-24T10:00:00Z';
  runPsql(`SELECT public.record_reading_heartbeat_at('${uPing}', '${mChs[0]}', 'ptab1', 1, 'web', '${tp0}'::timestamptz);`);
  runPsql(`SELECT public.record_reading_heartbeat_at('${uPing}', '${mChs[0]}', 'ptab2', 1, 'web', '${tp0}'::timestamptz + interval '16 seconds');`);
  runPsql(`SELECT public.record_reading_heartbeat_at('${uPing}', '${mChs[0]}', 'ptab1', 2, 'web', '${tp0}'::timestamptz + interval '32 seconds');`);
  runPsql(`SELECT public.record_reading_heartbeat_at('${uPing}', '${mChs[0]}', 'ptab2', 2, 'web', '${tp0}'::timestamptz + interval '48 seconds');`);
  const pingSecs = Number(runPsql(`SELECT active_read_seconds FROM public.reading WHERE user_id = '${uPing}' AND chapter_id = '${mChs[0]}';`));
  assert(pingSecs <= 48, `Multi-tab ping-pong exceeded wall-clock 48s (got ${pingSecs}s)`);

  // Verify nox_app cannot invoke record_reading_heartbeat_at to spoof p_now
  let spoofDenied = false;
  try {
    runPsql(
      `SELECT public.record_reading_heartbeat_at('${uTime}', '${mChs[0]}', 'tab_spoof', 1, 'web', '2099-01-01T00:00:00Z'::timestamptz);`,
      { role: 'nox_app' }
    );
  } catch (e) {
    spoofDenied = String(e.message || e.stderr || e).includes('permission denied');
  }
  assert(spoofDenied, 'nox_app must be denied execute permission on record_reading_heartbeat_at');

  // 100-hour deterministic time accumulation test (360,000s = 8000 x 45s intervals)
  runPsql(`
    DO $$
    DECLARE i int;
    BEGIN
      PERFORM public.record_reading_heartbeat_at('${uTime}'::uuid, '${mChs[2]}'::uuid, 'long_100h', 1, 'web', '2026-10-01T00:00:00Z'::timestamptz);
      FOR i IN 1..8000 LOOP
        PERFORM public.record_reading_heartbeat_at('${uTime}'::uuid, '${mChs[2]}'::uuid, 'long_100h', 2, 'web', '2026-10-01T00:00:00Z'::timestamptz + (i * interval '45 seconds'));
      END LOOP;
    END $$;
  `);
  const secs100h = Number(runPsql(`SELECT active_read_seconds FROM public.reading WHERE user_id = '${uTime}' AND chapter_id = '${mChs[2]}';`));
  assert(secs100h === 360000, `Expected 360000s (100h), got ${secs100h}`);
  recordResult('secret_abyss_stare', 'APROVADA', '1770s=bloqueada, 1800s=desbloqueada (+1200 XP), idle cap 45s, multi-tab bloqueada, 100h=360000s determinístico');
}

// --- Group H: Comments, Likes Received (no self-like!), Reactions, Follows ---
{
  const u = createUser('social_main');
  const otherUsers = Array.from({ length: 100 }, (_, i) => i + 1);
  // Create 100 helper users in one SQL batch
  const helpers = runPsql(`
    WITH ins_u AS (
      INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at)
      SELECT gen_random_uuid(), 'ach_qa_helper_' || g || '@test.nox.local', 'x', now()
      FROM generate_series(1, 100) AS g
      RETURNING id, email
    ), ins_m AS (
      INSERT INTO public.members (id, username, display_name, is_test)
      SELECT id, 'ach_qa_h_' || row_number() OVER (), 'Helper', true FROM ins_u
      RETURNING id
    )
    SELECT id FROM ins_m ORDER BY id;
  `).split('\n');
  assert(helpers.length === 100);

  const workId = runPsql(`SELECT id FROM public.works WHERE slug = 'ach-qa-single-1' LIMIT 1;`);
  // Comments: 1, 5, 10, 20, 50
  const cSteps = [[1, 'comment_1'], [5, 'comment_5'], [10, 'comment_10'], [20, 'comment_20'], [50, 'comment_50']];
  let firstCommentId = '';
  for (let c = 1; c <= 50; c++) {
    for (const [t, id] of cSteps) {
      if (t === c) assert(!getUnlocked(u).has(id), `${c - 1} comments must not unlock ${id}`);
    }
    const cid = runPsql(`INSERT INTO public.comments (user_id, work_id, body) VALUES ('${u}', '${workId}', 'Comentário ${c}') RETURNING id;`);
    if (c === 1) firstCommentId = cid;
    for (const [t, id] of cSteps) {
      if (t === c) {
        assertIntegrity(u, [id]);
        recordResult(id, 'APROVADA', `${c - 1}=bloqueada, ${c}=desbloqueada`);
      }
    }
  }

  // Self-like anti-fraud: user liking own comment must NOT count!
  runPsql(`INSERT INTO public.comment_likes (user_id, comment_id) VALUES ('${u}', '${firstCommentId}');`);
  // Likes received: 5, 25, 100 from helper users
  const lSteps = [[5, 'like_received_5'], [25, 'like_received_25'], [100, 'like_received_100']];
  for (let l = 1; l <= 100; l++) {
    for (const [t, id] of lSteps) {
      if (t === l) assert(!getUnlocked(u).has(id), `${l - 1} likes must not unlock ${id}`);
    }
    runPsql(`INSERT INTO public.comment_likes (user_id, comment_id) VALUES ('${helpers[l - 1]}', '${firstCommentId}');`);
    for (const [t, id] of lSteps) {
      if (t === l) {
        assertIntegrity(u, [id]);
        recordResult(id, 'APROVADA', `${l - 1}=bloqueada (auto-curtida ignorada), ${l}=desbloqueada`);
      }
    }
  }

  // Reactions: 10, 50
  const rChs = runPsql(`SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id WHERE w.slug = 'ach-qa-marathon' ORDER BY c.number LIMIT 50;`).split('\n');
  for (let r = 1; r <= 50; r++) {
    if (r === 10) assert(!getUnlocked(u).has('reaction_10'));
    if (r === 50) assert(!getUnlocked(u).has('reaction_50'));
    runPsql(`INSERT INTO public.chapter_reactions (chapter_id, visitor_id, emoji) VALUES ('${rChs[r - 1]}', '${u}', 'heart');`);
    if (r === 10) {
      assertIntegrity(u, ['reaction_10']);
      recordResult('reaction_10', 'APROVADA', '9=bloqueada, 10=desbloqueada (+100 XP)');
    }
    if (r === 50) {
      assertIntegrity(u, ['reaction_50']);
      recordResult('reaction_50', 'APROVADA', '49=bloqueada, 50=desbloqueada (+350 XP)');
    }
  }

  // Following (1) & Followers (5, 20)
  runPsql(`INSERT INTO public.user_follows (follower_id, following_id) VALUES ('${u}', '${helpers[0]}');`);
  assertIntegrity(u, ['social_first_follow']);
  recordResult('social_first_follow', 'APROVADA', 'Desbloqueou ao seguir 1 usuário (+100 XP)');

  for (let f = 1; f <= 20; f++) {
    if (f === 5) assert(!getUnlocked(u).has('social_followers_5'));
    if (f === 20) assert(!getUnlocked(u).has('social_followers_20'));
    runPsql(`INSERT INTO public.user_follows (follower_id, following_id) VALUES ('${helpers[f - 1]}', '${u}');`);
    if (f === 5) {
      assertIntegrity(u, ['social_followers_5']);
      recordResult('social_followers_5', 'APROVADA', '4=bloqueada, 5=desbloqueada (+300 XP)');
    }
    if (f === 20) {
      assertIntegrity(u, ['social_followers_20']);
      recordResult('social_followers_20', 'APROVADA', '19=bloqueada, 20=desbloqueada (+1000 XP)');
    }
  }
}

// --- Group I: Level Reached (5, 10, 20, 35, 50) ---
{
  const u = createUser('levels');
  // Formula: XP for level L = 50*(L-1)^2 + 100*(L-1)
  const lvlTargets = [
    [5, 'level_5'], [10, 'level_10'], [20, 'level_20'], [35, 'level_35'], [50, 'level_50']
  ];
  for (const [lvl, id] of lvlTargets) {
    const reqXp = 50 * (lvl - 1) * (lvl - 1) + 100 * (lvl - 1);
    runPsql(`UPDATE public.members SET xp = ${reqXp - 1}, season_xp = ${reqXp - 1}, lifetime_xp = ${reqXp - 1} WHERE id = '${u}';`);
    assert(!getUnlocked(u).has(id), `XP=${reqXp - 1} must not unlock ${id}`);
    runPsql(`UPDATE public.members SET xp = ${reqXp}, season_xp = ${reqXp}, lifetime_xp = ${reqXp} WHERE id = '${u}';`);
    assertIntegrity(u, [id]);
    recordResult(id, 'APROVADA', `XP=${reqXp - 1} (Nv.${lvl - 1})=bloqueada, XP=${reqXp} (Nv.${lvl})=desbloqueada`);
  }
}

// --- Group J: Activities (Search, Tags, Most Read, Ranking, Scan View, Offline 1/5/20, Batch, Easter Egg) ---
{
  const u = createUser('activities');
  const chs = runPsql(`SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id WHERE w.slug = 'ach-qa-marathon' ORDER BY c.number LIMIT 20;`).split('\n');

  const singleActs = [
    ['search_catalog', 'SEARCH_USED', 'catalog_search'],
    ['explore_tags', 'TAG_FILTER_USED', 'tag_filter'],
    ['sort_views', 'MOST_READ_CHECKED', 'sort_views'],
    ['ranking_visit', 'RANKING_VISITED', 'ranking_visit'],
    ['scan_profile_view', 'SCAN_PAGE_VIEW', 'project-nox'],
    ['offline_batch', 'OFFLINE_BATCH', 'work-1'],
    ['secret_easter_egg_finder', 'EASTER_EGG', 'nox-abyss-archive-07']
  ];
  for (const [achId, actType, key] of singleActs) {
    assert(!getUnlocked(u).has(achId));
    runPsql(`INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key) VALUES ('${u}', '${actType}', '${key}');`);
    assertIntegrity(u, [achId]);
    recordResult(achId, 'APROVADA', `Atividade ${actType} desbloqueada e persistida`);
  }

  // Offline downloads: 1, 5, 20
  for (let d = 1; d <= 20; d++) {
    if (d === 1) assert(!getUnlocked(u).has('offline_first'));
    if (d === 5) assert(!getUnlocked(u).has('offline_5'));
    if (d === 20) assert(!getUnlocked(u).has('offline_20'));
    runPsql(`INSERT INTO public.member_achievement_activities (user_id, activity_type, dedupe_key) VALUES ('${u}', 'OFFLINE_DOWNLOAD', '${chs[d - 1]}');`);
    if (d === 1) { assertIntegrity(u, ['offline_first']); recordResult('offline_first', 'APROVADA', '0=bloqueada, 1=desbloqueada (+80 XP)'); }
    if (d === 5) { assertIntegrity(u, ['offline_5']); recordResult('offline_5', 'APROVADA', '4=bloqueada, 5=desbloqueada (+200 XP)'); }
    if (d === 20) { assertIntegrity(u, ['offline_20']); recordResult('offline_20', 'APROVADA', '19=bloqueada, 20=desbloqueada (+500 XP)'); }
  }
}

// Verify ALL 120 achievements have a verified result!
for (const a of catalog) {
  assert(matrixResults.has(a.id), `Achievement ${a.id} (${a.condition_type}) was NOT individually tested!`);
}
console.log(`All 120 catalog entries verified (${activeCatalog.length} active APROVADA + ${retiredCatalog.length} APOSENTADA)!`);

console.log('[5/6] Testing concurrency race condition, owner reset semantics, and Mihon+Web cross-client sync...');
// Concurrency test: 2 parallel psql processes evaluating same unlocked threshold simultaneously
{
  const uRace = createUser('race');
  const chId = runPsql(`SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id WHERE w.slug = 'ach-qa-single-1' LIMIT 1;`);
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at) VALUES ('${uRace}', '${chId}', 1, 1, now());`);
  // Also force concurrent evaluate_achievements calls
  const p1 = `sudo -u postgres psql -d ${DB_NAME} -c "SELECT public.evaluate_achievements('${uRace}'::uuid, 'ALL');"`;
  const p2 = `sudo -u postgres psql -d ${DB_NAME} -c "SELECT public.evaluate_achievements('${uRace}'::uuid, 'ALL');"`;
  if (SSH_TARGET) {
    execFileSync('ssh', ['-o', 'BatchMode=yes', SSH_TARGET, `${p1} & ${p2} & wait`], {
      env: { ...process.env, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK || '/tmp/opencode/nox-agent.sock' }
    });
  } else {
    execFileSync('bash', ['-c', `${p1} & ${p2} & wait`]);
  }
  assertIntegrity(uRace, ['first_step', 'works_1', 'read_1', 'complete_1', 'secret_perfectionist']);
}

// Owner reset test: historical 87 chapters + reset_at -> reading 1 new chapter unlocks ONLY read_1 (NOT read_5..60!)
{
  const uOwner = createUser('owner_sim');
  const chs = runPsql(`SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id WHERE w.slug = 'ach-qa-mass-2500' ORDER BY c.number LIMIT 90;`).split('\n');
  runPsql(`
    UPDATE public.members SET xp = 12200, season_xp = 12200, lifetime_xp = 12200, bio = 'old bio' WHERE id = '${uOwner}';
    INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at)
    SELECT '${uOwner}', id, 1, 1, now() - interval '2 days', now() - interval '2 days', now() - interval '2 days'
    FROM unnest(ARRAY[${chs.slice(0, 87).map((c) => `'${c}'::uuid`).join(',')}]) AS id;

    -- Simulate historical cleanup + baseline + reset_at = now() - 1 hour
    DELETE FROM public.member_achievements WHERE user_id = '${uOwner}';
    DELETE FROM public.achievement_unlock_events WHERE user_id = '${uOwner}';
    DELETE FROM public.xp_awards WHERE user_id = '${uOwner}' AND source = 'ACHIEVEMENT';
    INSERT INTO public.achievement_user_resets (user_id, reset_at, baseline)
    VALUES ('${uOwner}', now() - interval '1 hour', '{"CHAPTERS_READ":87,"LEVEL_REACHED":15}'::jsonb);
  `);

  // RECONCILE must award NOTHING
  const rec = runPsql(`SELECT public.evaluate_achievements('${uOwner}'::uuid, 'RECONCILE');`);
  assert(rec === '[]', `RECONCILE for reset user must return [], got ${rec}`);

  // Update avatar -> unlocks ONLY first_avatar (NOT first_step, NOT shop_equip_title, NOT profile_setup)
  const mediaAv = runPsql(`INSERT INTO public.media (provider, provider_key, mime, width, height, bytes, sha256, created_by) VALUES ('local','qa_ow','image/png',64,64,100,'ghi','${uOwner}') RETURNING id;`);
  runPsql(`UPDATE public.members SET avatar_id = '${mediaAv}' WHERE id = '${uOwner}';`);
  let unl = getUnlocked(uOwner);
  assert(unl.has('first_avatar') && !unl.has('first_step') && !unl.has('shop_equip_title') && !unl.has('profile_setup') && !unl.has('level_5') && !unl.has('level_10'),
    `Reset user avatar update leaked extra unlocks: ${[...unl.keys()].join(',')}`);

  // Read 1 new chapter after reset -> unlocks read_1 (1 post-reset), NOT read_5/15/30/60 (even though total=88!)
  runPsql(`INSERT INTO public.reading (user_id, chapter_id, page, max_page, started_at, updated_at, completed_at) VALUES ('${uOwner}', '${chs[87]}', 1, 1, now(), now(), now());`);
  unl = getUnlocked(uOwner);
  assert(unl.has('read_1') && !unl.has('read_5') && !unl.has('read_15') && !unl.has('read_30') && !unl.has('read_60'),
    `Reset user reading 1 new chapter must only unlock read_1, got: ${[...unl.keys()].join(',')}`);
}

// Cross-client Web + Mihon XP/achievement idempotency test
{
  const uCross = createUser('cross_mihon');
  const chId = runPsql(`SELECT c.id FROM public.chapters c JOIN public.works w ON w.id = c.work_id WHERE w.slug = 'ach-qa-single-2' LIMIT 1;`);
  runPsql(`
    INSERT INTO public.reading_sync_events (user_id, client_source, client_event_id, chapter_id, page, completed)
    VALUES ('${uCross}', 'mihon', 'evt-1', '${chId}', 1, true)
    ON CONFLICT DO NOTHING;
    INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
    VALUES ('${uCross}', '${chId}', 1, 1, now())
    ON CONFLICT (user_id, chapter_id) DO UPDATE SET completed_at = COALESCE(reading.completed_at, EXCLUDED.completed_at);
    INSERT INTO public.xp_awards (id, user_id, chapter_id, amount, source)
    VALUES (gen_random_uuid(), '${uCross}', '${chId}', 150, 'mihon')
    ON CONFLICT (user_id, chapter_id) DO NOTHING;
    -- Now simulate Web completing the exact same chapter
    INSERT INTO public.reading (user_id, chapter_id, page, max_page, completed_at)
    VALUES ('${uCross}', '${chId}', 1, 1, now())
    ON CONFLICT (user_id, chapter_id) DO UPDATE SET completed_at = COALESCE(reading.completed_at, EXCLUDED.completed_at);
    INSERT INTO public.xp_awards (id, user_id, chapter_id, amount, source)
    VALUES (gen_random_uuid(), '${uCross}', '${chId}', 150, 'web')
    ON CONFLICT (user_id, chapter_id) DO NOTHING;
  `);
  const chXpCount = Number(runPsql(`SELECT count(*) FROM public.xp_awards WHERE user_id = '${uCross}' AND chapter_id = '${chId}';`));
  const activeSecs = Number(runPsql(`SELECT active_read_seconds FROM public.reading WHERE user_id = '${uCross}' AND chapter_id = '${chId}';`));
  assert(chXpCount === 1, `Expected 1 chapter XP award across Mihon+Web, got ${chXpCount}`);
  assert(activeSecs === 0, `Chapter completion must not fabricate active_read_seconds (got ${activeSecs})`);
  assertIntegrity(uCross, ['read_1']);
}

console.log('[6/6] Cleaning up synthetic fixtures in nox_ach_test...');
runPsql(`
  DELETE FROM public.members WHERE username LIKE 'ach_qa_%';
  DELETE FROM auth.users WHERE email LIKE 'ach_qa_%@test.nox.local';
  DELETE FROM public.works WHERE slug LIKE 'ach-qa-%' OR slug = 'distant-sky';
  DELETE FROM public.scans WHERE slug = 'ach-qa-partner-scan';
`);

const summary = {
  total: catalog.length,
  active_approved: activeCatalog.filter((a) => matrixResults.get(a.id)?.status === 'APROVADA').length,
  retired_verified: retiredCatalog.filter((a) => matrixResults.get(a.id)?.status === 'APOSENTADA').length,
  entries: catalog.map((a) => ({
    id: a.id,
    title: a.title,
    condition_type: a.condition_type,
    condition_value: a.condition_value,
    xp_reward: a.xp_reward,
    canonical_id: a.canonical_id,
    retired_at: a.retired_at,
    ...matrixResults.get(a.id)
  }))
};

if (REPORT_OUT) {
  mkdirSync(path.dirname(REPORT_OUT), { recursive: true });
  writeFileSync(REPORT_OUT, JSON.stringify(summary, null, 2));
}

console.log(`SUCCESS: 120/120 catalog entries verified (${summary.active_approved} active APROVADA, ${summary.retired_verified} APOSENTADA), concurrency/reset/time/Mihon-Web sync PASSED!`);
