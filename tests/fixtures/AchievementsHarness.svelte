<script lang="ts">
  import '../../src/app.css';
  import MySpace from '../../src/routes/me/+page.svelte';

  const member = {
    id: '',
    display_name: 'Leitor com nome propositalmente extenso',
    username: 'leitor_de_teste_com_nome_longo',
    avatar_id: null,
    avatar_crop: { x: 50, y: 50, zoom: 1 },
    banner_id: null,
    banner_crop: { x: 50, y: 50, zoom: 1 },
    frame_id: null,
    avatar_frame_id: null,
    name_color: null,
    equipped_title_id: 'Explorador das Sombras',
    xp: 12540,
    created_at: '2026-01-01',
    blur_nsfw: false,
    privacy_show_achievements: true,
    privacy_show_cosmetics: true,
    privacy_show_favorites: true,
    privacy_show_reading_history: true,
    privacy_show_scans: true,
    privacy_scan_mode: 'PRIMARY'
  };

  const achievements = [
    {
      id: 'ach-1',
      title: 'Explorador das Sombras',
      description: 'Leia o primeiro capítulo de uma obra do gênero suspense psicológico.',
      category: 'LEITURA',
      rarity: 'COMUM',
      icon: 'Moon',
      unlocked: true,
      is_secret: false,
      xp_reward: 50,
      badge_color: '#8b5cf6',
      unlocked_at: '2026-09-01'
    },
    {
      id: 'ach-2',
      title: 'Colecionador de Histórias Intermináveis',
      description:
        'Conclua a leitura de uma obra com mais de duzentos capítulos publicados e mantenha o progresso sincronizado entre todos os dispositivos conectados.',
      category: 'LEITURA',
      rarity: 'RARA',
      icon: 'BookOpen',
      unlocked: true,
      is_secret: false,
      xp_reward: 300,
      badge_color: '#60a5fa',
      unlocked_at: '2026-09-10'
    },
    {
      id: 'ach-3',
      title: 'Maratonista Noturno',
      description: 'Leia por três horas seguidas sem fechar o leitor.',
      category: 'PROGRESSAO',
      rarity: 'EPICA',
      icon: 'Flame',
      unlocked: false,
      is_secret: false,
      xp_reward: 500,
      progress_current: 2,
      progress_target: 3
    },
    {
      id: 'ach-4',
      title: '???',
      description: '',
      category: 'SECRETAS',
      rarity: 'MITICA',
      icon: 'Crown',
      unlocked: false,
      is_secret: true,
      xp_reward: 1000
    },
    {
      id: 'ach-5',
      title: 'Curador de Cosméticos',
      description: 'Equipe um conjunto completo de cosméticos pela primeira vez.',
      category: 'LOJA',
      rarity: 'INCOMUM',
      icon: 'Sparkles',
      unlocked: false,
      is_secret: false,
      xp_reward: 120,
      progress_current: 1,
      progress_target: 4
    },
    {
      id: 'ach-6',
      title: 'Lenda do Project Nox',
      description: 'Desbloqueie todas as conquistas raras do catálogo.',
      category: 'PROGRESSAO',
      rarity: 'LENDARIA',
      icon: 'Trophy',
      unlocked: false,
      is_secret: false,
      xp_reward: 800,
      progress_current: 0,
      progress_target: 10
    }
  ];

  const data: any = {
    member,
    library: [],
    history: [],
    achievements,
    notifications: [],
    offlineDownloads: []
  };
</script>

<div id="my-space">
  <MySpace {data} form={null} />
</div>
