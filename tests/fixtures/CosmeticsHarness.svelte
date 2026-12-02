<script lang="ts">
  import '../../src/app.css';
  import CosmeticsInventory from '../../src/lib/components/CosmeticsInventory.svelte';
  import type { Cosmetic } from '../../src/lib/cosmetics-profile';

  const profile = {
    id: 'member-harness',
    display_name: 'Leitor com nome propositalmente extenso',
    username: 'leitor_de_teste_com_nome_longo',
    avatar_id: null,
    avatar_crop: { x: 50, y: 50, zoom: 1 },
    banner_id: null,
    banner_crop: { x: 50, y: 50, zoom: 1 },
    frame_id: null,
    avatar_frame_id: 'frame-moldura-sombria',
    name_color: 'color-roxo-profundo',
    equipped_title_id: 'Explorador das Sombras',
    equipped_banner_id: 'banner-neon',
    equipped_badge_id: 'badge-lunar'
  };

  const items: Cosmetic[] = [
    {
      id: 'frame-moldura-sombria',
      name: 'Moldura Sombria',
      description: 'Uma moldura envolta em névoa violeta.',
      kind: 'AVATAR_FRAME',
      rarity: 'LENDARIA',
      style_data: { frame_scale: 1 }
    },
    {
      id: 'color-roxo-profundo',
      name: 'Roxo Profundo',
      description: 'Nome em tom violeta profundo.',
      kind: 'NAME_COLOR',
      rarity: 'RARA',
      style_data: { color: '#a78bfa' }
    },
    {
      id: 'title-explorador',
      name: 'Explorador das Sombras',
      description: 'Leia o primeiro capítulo de uma obra do gênero suspense psicológico.',
      kind: 'TITLE',
      rarity: 'EPICA',
      style_data: {}
    },
    {
      id: 'banner-neon',
      name: 'Banner Neon Noturno',
      description: 'Banner com brilho neon sobre a cidade.',
      kind: 'PROFILE_BANNER',
      rarity: 'MITICA',
      style_data: { background: '#1e1b4b' }
    },
    {
      id: 'badge-lunar',
      name: 'Selo Lunar',
      description: 'Selo concedido a leitores noturnos.',
      kind: 'BADGE',
      rarity: 'INCOMUM',
      style_data: {}
    },
    {
      id: 'frame-cristal-glacial',
      name: 'Moldura de Cristal Glacial com Nome Extensamente Longo',
      description:
        'Uma moldura de cristal que reflete a luz do inverno e permanece visível em qualquer largura de tela.',
      kind: 'AVATAR_FRAME',
      rarity: 'COMUM',
      style_data: { frame_scale: 1 }
    },
    {
      id: 'color-verde-esmeralda',
      name: 'Verde Esmeralda',
      description: 'Nome em tom esmeralda.',
      kind: 'NAME_COLOR',
      rarity: 'COMUM',
      style_data: { color: '#10b981' }
    },
    {
      id: 'title-colecionador',
      name: 'Colecionador de Histórias Intermináveis',
      description: 'Conclua a leitura de uma obra com mais de duzentos capítulos publicados.',
      kind: 'TITLE',
      rarity: 'RARA',
      style_data: {}
    },
    {
      id: 'banner-aurora',
      name: 'Banner Aurora Boreal',
      description: 'Banner com aurora boreal em movimento.',
      kind: 'PROFILE_BANNER',
      rarity: 'EPICA',
      style_data: { background: '#0f172a' }
    }
  ];
</script>

<div class="harness-shell">
  <div class="harness-panel">
    <CosmeticsInventory {items} member={profile} {profile} />
  </div>
</div>

<style>
  :global(body) { margin: 0; background: #07040d; }
  .harness-shell { padding: 1.25rem; }
  /* Mirrors the /me content column so grid columns match production density. */
  .harness-panel { width: min(100%, 1080px); margin: 0 auto; }
</style>
