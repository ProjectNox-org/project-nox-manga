<script lang="ts">
  import '../../src/app.css';
  import Layout from '../../src/routes/+layout.svelte';
  import PublicProfile from '../../src/routes/u/[username]/+page.svelte';

  const params =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();
  const scenario = params.get('scenario') || 'full';
  const initialTab = params.get('tab');

  if (initialTab && typeof window !== 'undefined') {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', initialTab);
    window.history.replaceState({}, '', url.toString());
  }

  const baseFavorites = [
    {
      id: 'w-1',
      slug: 'shadow-monarch-eclipse',
      title: 'Shadow Monarch: Eclipse',
      kind: 'MANHWA',
      status: 'ONGOING',
      cover_id: 'cover-1',
      total_chapters: 142,
      year: 2024
    },
    {
      id: 'w-2',
      slug: 'astral-blade-chronicles',
      title: 'Astral Blade Chronicles',
      kind: 'MANGA',
      status: 'ONGOING',
      cover_id: 'cover-2',
      total_chapters: 88,
      year: 2023
    },
    {
      id: 'w-3',
      slug: 'nocturne-academy',
      title: 'Nocturne Academy Zero',
      kind: 'MANHUA',
      status: 'COMPLETED',
      cover_id: 'cover-3',
      total_chapters: 210,
      year: 2022
    },
    {
      id: 'w-4',
      slug: 'obsidian-crown',
      title: 'Obsidian Crown of Stars',
      kind: 'MANHWA',
      status: 'ONGOING',
      cover_id: 'cover-4',
      total_chapters: 64,
      year: 2025
    },
    {
      id: 'w-5',
      slug: 'crimson-horizon',
      title: 'Crimson Horizon Protocol',
      kind: 'MANGA',
      status: 'ONGOING',
      cover_id: 'cover-5',
      total_chapters: 53,
      year: 2025
    },
    {
      id: 'w-6',
      slug: 'velvet-labyrinth',
      title: 'Velvet Labyrinth Keeper',
      kind: 'NOVEL',
      status: 'HIATUS',
      cover_id: 'cover-6',
      total_chapters: 91,
      year: 2024
    }
  ];

  const baseReadings = [
    {
      work_id: 'w-1',
      work_slug: 'shadow-monarch-eclipse',
      work_title: 'Shadow Monarch: Eclipse',
      work_cover_id: 'cover-1',
      work_adult_only: false,
      chapter_catalog_id: 'ch-142',
      chapter_label: 'Cap. 142 — Soberano do Véu',
      scan_slug: 'project-nox',
      scan_name: 'Project Nox',
      updated_at: '2026-12-01T21:15:00Z'
    },
    {
      work_id: 'w-2',
      work_slug: 'astral-blade-chronicles',
      work_title: 'Astral Blade Chronicles',
      work_cover_id: 'cover-2',
      work_adult_only: false,
      chapter_catalog_id: 'ch-88',
      chapter_label: 'Cap. 88 — Lâmina Silenciosa',
      scan_slug: 'project-nox',
      scan_name: 'Project Nox',
      updated_at: '2026-12-01T18:40:00Z'
    }
  ];

  const isLong = scenario === 'long-names';
  const isEmptyPrivate = scenario === 'empty-private';
  const isVisitor = scenario === 'visitor';
  const isAnon = scenario === 'anonymous';

  const profileData: any = {
    pathname: isLong ? '/u/alexander_chronos_maximilian' : '/u/awerkori',
    config: { site_name: 'Project Nox' },
    role: isAnon ? null : isVisitor ? 'USER' : 'ADMIN',
    ageStatus: 'ADULT',
    unread: 2,
    user: isAnon
      ? null
      : {
          id: isVisitor
            ? '22222222-2222-4222-8222-222222222222'
            : '11111111-1111-4111-8111-111111111111',
          username: isVisitor ? 'leitor_nox' : 'awerkori',
          display_name: isVisitor ? 'Leitor Nox' : 'awerkori'
        },
    profile: isAnon
      ? null
      : {
          id: isVisitor
            ? '22222222-2222-4222-8222-222222222222'
            : '11111111-1111-4111-8111-111111111111',
          username: isVisitor ? 'leitor_nox' : 'awerkori',
          display_name: isVisitor ? 'Leitor Nox' : 'awerkori',
          avatar_id: isVisitor ? null : 'avatar-hero',
          avatar_frame_id: isVisitor ? null : 'frame_cosmic_nox'
        },
    viewerAuthenticated: !isAnon,
    isFollowing: false,
    followersCount: isEmptyPrivate ? 0 : 128,
    followingCount: isEmptyPrivate ? 0 : 42,
    isSelf: scenario === 'full' || isLong,
    canViewAchievements: !isEmptyPrivate,
    canViewCosmetics: !isEmptyPrivate,
    canViewFavorites: !isEmptyPrivate,
    canViewReadingHistory: !isEmptyPrivate,
    member: {
      id: '11111111-1111-4111-8111-111111111111',
      username: isLong ? 'alexander_chronos_maximilian_dev' : 'awerkori',
      display_name: isLong
        ? 'Alexander Maximilian Chronos do Observatório Noturno'
        : 'awerkori',
      bio: isEmptyPrivate
        ? ''
        : 'Fundador e arquiteto do Project Nox. Colecionando manhwas cósmicos, conquistas lendárias e coordenadas estelares.',
      xp: scenario === 'full' ? 8400 : 14500,
      season_xp: isEmptyPrivate ? 240 : 14520,
      avatar_id: isEmptyPrivate ? null : 'avatar-hero',
      banner_id: isEmptyPrivate ? null : 'banner-hero',
      equipped_banner_id: null,
      avatar_frame_id: isEmptyPrivate ? null : 'frame_cosmic_nox',
      name_color: isEmptyPrivate ? null : 'color_amethyst_radiant',
      equipped_title_id: isEmptyPrivate ? null : 'primeiro-desperto',
      equipped_site_title_id: isEmptyPrivate ? null : 'site_leader',
      equipped_scan_title_id: isEmptyPrivate ? null : 'scan:04872e99-37ad-4d45-aed4-35759d0eae33',
      equipped_badge_id: null,
      featured_achievement_id: null,
      privacy_show_achievements: !isEmptyPrivate,
      privacy_show_cosmetics: !isEmptyPrivate,
      privacy_show_favorites: !isEmptyPrivate,
      privacy_show_reading_history: !isEmptyPrivate,
      privacy_show_scans: !isEmptyPrivate,
      privacy_scan_mode: 'PRIMARY',
      admin_hide_scan_badges: false,
      avatar_crop: { x: 50, y: 50, zoom: 1.05 },
      banner_crop: { x: 50, y: 45, zoom: 1.0 },
      created_at: '2026-01-15T00:00:00Z'
    },
    stats: {
      chapters_read: isEmptyPrivate ? 0 : 418,
      favorites: isEmptyPrivate ? 0 : baseFavorites.length,
      achievements_unlocked: isEmptyPrivate ? 0 : 19,
      achievements_total: 45,
      cosmetics_count: isEmptyPrivate ? 0 : 6
    },
    staffRole: isEmptyPrivate ? null : 'ADMIN',
    activeTitles: isEmptyPrivate
      ? []
      : isLong
        ? [
            {
              id: 't-long-rank',
              category: 'LOJA_RANKING',
              name: 'Cartógrafo Supremo da Constelação de Órion'
            },
            { id: 'site_leader', category: 'SITE', name: 'LÍDER' },
            {
              id: 'scan:long',
              category: 'SCAN',
              tier: 'OWNER',
              href: '/scans/project-nox',
              name: 'Dono · Project Nox Traduções & Arquivo Estelar'
            }
          ]
        : [
            { id: 'primeiro-desperto', category: 'LOJA_RANKING', name: 'Primeiro Desperto' },
            { id: 'site_leader', category: 'SITE', name: 'LÍDER' },
            {
              id: 'scan:0487',
              category: 'SCAN',
              tier: 'OWNER',
              href: '/scans/project-nox',
              name: 'Dono · Project Nox'
            }
          ],
    equipped_title_name: isEmptyPrivate ? null : 'Primeiro Desperto',
    rarityCounts: isEmptyPrivate
      ? { MITICA: 0, LENDARIA: 0, EPICA: 0, RARA: 0, INCOMUM: 0, COMUM: 0 }
      : { MITICA: 1, LENDARIA: 3, EPICA: 5, RARA: 6, INCOMUM: 3, COMUM: 1 },
    scanRoles: isEmptyPrivate
      ? []
      : [
          {
            role: 'OWNER',
            fullTitle: 'Dono · Project Nox',
            primaryPosition: { name: 'Líder de Projeto' },
            scan: {
              id: '04872e99-37ad-4d45-aed4-35759d0eae33',
              name: 'Project Nox',
              slug: 'project-nox',
              logo_id: null,
              is_official: true,
              created_at: '2026-01-20T00:00:00Z'
            }
          }
        ],
    cosmetics: isEmptyPrivate
      ? []
      : [
          {
            id: 'primeiro-desperto',
            name: 'Primeiro Desperto',
            kind: 'TITLE',
            rarity: 'LENDARIA',
            origin: 'RANKING',
            description: 'Conquistado ao inaugurar a primeira temporada da biblioteca.'
          },
          {
            id: 'site_leader',
            name: 'Líder',
            kind: 'TITLE',
            title_category: 'SITE',
            equip_slot: 'SITE_TITLE',
            rarity: 'MITICA',
            origin: 'SITE',
            description: 'Cargo institucional máximo do Project Nox.'
          },
          {
            id: 'frame_cosmic_nox',
            name: 'Anel de Nebulosa',
            kind: 'AVATAR_FRAME',
            rarity: 'EPICA',
            origin: 'SHOP',
            description: 'Órbita violeta e dourada para avatares.'
          },
          {
            id: 'color_amethyst_radiant',
            name: 'Ametista Radiante',
            kind: 'NAME_COLOR',
            rarity: 'RARA',
            origin: 'SHOP',
            description: 'Brilho violeta suave no nome público.'
          }
        ],
    achievements: isEmptyPrivate
      ? []
      : [
          {
            id: 'ach-1',
            title: 'Primeiro Desperto',
            description: 'Alcançou o marco inicial da temporada cósmica.',
            rarity: 'MITICA',
            xp_reward: 500,
            icon: 'crown',
            unlocked: true,
            unlocked_at: '2026-06-12T10:00:00Z'
          },
          {
            id: 'ach-2',
            title: 'Leitor Voraz',
            description: 'Concluiu mais de 300 capítulos publicados.',
            rarity: 'LENDARIA',
            xp_reward: 250,
            icon: 'book',
            unlocked: true,
            unlocked_at: '2026-09-20T14:30:00Z'
          }
        ],
    favorites: isEmptyPrivate ? [] : baseFavorites,
    recentReadings: isEmptyPrivate ? [] : baseReadings
  };
</script>

<Layout data={profileData}>
  <PublicProfile data={profileData} />
</Layout>
