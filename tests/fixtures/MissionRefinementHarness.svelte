<script lang="ts">
  import '../../src/app.css';
  import CosmeticsInventory from '../../src/lib/components/CosmeticsInventory.svelte';
  import AchievementNotifier from '../../src/lib/components/AchievementNotifier.svelte';
  import XpProgressionToast from '../../src/lib/components/XpProgressionToast.svelte';
  import { rewardToastQueue } from '../../src/lib/reward-toast-queue';
  import { Crown, ShieldCheck, Users, Sparkles } from '@lucide/svelte';
  import type { Cosmetic } from '../../src/lib/cosmetics-profile';

  const params = typeof window !== 'undefined'
    ? new URLSearchParams(window.location.search)
    : new URLSearchParams();
  const mode = params.get('mode') || 'cosmetics';

  const profile = {
    id: 'user-qa-1',
    display_name: 'Awerkori',
    username: 'awerkori',
    avatar_id: null,
    avatar_crop: { x: 50, y: 50, zoom: 1 },
    avatar_frame_id: 'frame_cosmic_nox',
    name_color: 'color_amethyst_radiant',
    equipped_title_id: 'iniciado-nox',
    equipped_site_title_id: 'site_leader',
    equipped_scan_title_id: 'scan:04872e99-37ad-4d45-aed4-35759d0eae33',
    equipped_banner_id: 'banner_void_nebula',
    equipped_comment_banner_id: 'banner_void_nebula',
    xp: 13015,
    season_xp: 13215
  };

  const items: Cosmetic[] = [
    {
      id: 'iniciado-nox',
      name: 'Iniciado da Nox',
      description: 'Título inicial concedido a todos os leitores do Project Nox.',
      kind: 'TITLE',
      rarity: 'COMUM',
      origin: 'DEFAULT',
      origin_label: 'Padrão',
      title_category: 'LOJA_RANKING',
      equip_slot: 'TITLE',
      style_data: {}
    },
    {
      id: 'titulo-nv10-tecelao-sombras',
      name: 'Andarilho do Vazio',
      description: 'Desbloqueado ao alcançar o Nível 10 na temporada.',
      kind: 'TITLE',
      rarity: 'INCOMUM',
      origin: 'RANKING',
      origin_label: 'Ranking',
      title_category: 'LOJA_RANKING',
      equip_slot: 'TITLE',
      style_data: {}
    },
    {
      id: 'site_leader',
      name: 'Líder',
      description: 'Liderança executiva e governança integral do Project Nox.',
      kind: 'TITLE',
      rarity: 'MITICA',
      origin: 'SITE',
      origin_label: 'Site',
      title_category: 'SITE',
      equip_slot: 'SITE_TITLE',
      style_data: { siteRole: 'ADMIN' }
    },
    {
      id: 'scan:04872e99-37ad-4d45-aed4-35759d0eae33',
      name: 'Dono · Project Nox',
      description: 'Dono da equipe editorial Project Nox.',
      kind: 'TITLE',
      rarity: 'LENDARIA',
      origin: 'SCAN',
      origin_label: 'Scan',
      title_category: 'SCAN',
      equip_slot: 'SCAN_TITLE',
      style_data: { scanRole: 'OWNER' }
    },
    {
      id: 'frame_cosmic_nox',
      name: 'Borda Cósmica Nox',
      description: 'Anel forjado em ametista espacial com gemas astrais.',
      kind: 'AVATAR_FRAME',
      rarity: 'RARA',
      origin: 'SHOP',
      origin_label: 'Comprado',
      style_data: { frame_scale: 1 }
    },
    {
      id: 'color_amethyst_radiant',
      name: 'Ametista Real',
      description: 'Tonalidade luminosa exclusiva para seu nome.',
      kind: 'NAME_COLOR',
      rarity: 'EPICA',
      origin: 'SHOP',
      origin_label: 'Comprado',
      style_data: { color: '#d8b4fe' }
    },
    {
      id: 'banner_void_nebula',
      name: 'Nebulosa do Abismo',
      description: 'Fundo estelar profundo para perfil e comentários.',
      kind: 'PROFILE_BANNER',
      rarity: 'LENDARIA',
      origin: 'SHOP',
      origin_label: 'Comprado',
      style_data: { background: 'linear-gradient(135deg, #1e1b4b 0%, #4c1d95 100%)' }
    }
  ];

  if (typeof window !== 'undefined') {
    (window as any).__noxTriggerGoldToast = () => {
      rewardToastQueue.reset();
      rewardToastQueue.enqueueAchievement({
        eventId: 901,
        achievementId: 'first_avatar',
        title: 'Rosto no Abismo',
        description: 'Subiu seu avatar personalizado pela primeira vez.',
        xp: 100,
        rarity: 'COMUM'
      });
    };
    (window as any).__noxTriggerPurpleToast = () => {
      rewardToastQueue.reset();
      window.dispatchEvent(
        new CustomEvent('nox-xp-awarded', {
          detail: { amount: 150, total_xp: 13365, title: 'Capítulo 42 concluído!' }
        })
      );
    };
  }
</script>

<div class="qa-shell">
  <header class="qa-topbar">
    <strong>Project Nox</strong>
    <span>QA Visual</span>
  </header>

  <main class="qa-main">
    {#if mode === 'cosmetics'}
      <section class="qa-card">
        <h1 class="qa-h1">Meus Cosméticos ({items.length})</h1>
        <CosmeticsInventory {items} member={profile} {profile} />
      </section>
    {:else if mode === 'titles'}
      <div class="qa-profiles-stack">
        {#each [
          {
            label: '1 Título Ativo (Loja / Ranking)',
            titles: [{ cat: 'LOJA_RANKING', name: 'Iniciado da Nox' }]
          },
          {
            label: '2 Títulos Ativos (Loja / Ranking + Site)',
            titles: [
              { cat: 'LOJA_RANKING', name: 'Iniciado da Nox' },
              { cat: 'SITE', name: 'Líder' }
            ]
          },
          {
            label: '3 Títulos Ativos Simultâneos (Loja / Ranking + Site + Scans)',
            titles: [
              { cat: 'LOJA_RANKING', name: 'Iniciado da Nox' },
              { cat: 'SITE', name: 'Líder' },
              { cat: 'SCAN', name: 'Dono · Project Nox' }
            ]
          },
          {
            label: 'Títulos Longos em Tela Estreita (Stress Wrap)',
            titles: [
              { cat: 'LOJA_RANKING', name: 'Campeão da 1ª Temporada — Despertar Cósmico' },
              { cat: 'SITE', name: 'Moderador' },
              { cat: 'SCAN', name: 'Administrador · Scan Com Nome Extensamente Longo' }
            ]
          }
        ] as stateCase (stateCase.label)}
          <section class="qa-profile-header-box" data-testid="profile-title-case">
            <span class="qa-case-label">{stateCase.label}</span>
            <div class="qa-title-row">
              <strong class="qa-display-name">Awerkori</strong>
              <span class="qa-level-pill"><Crown size={12} /> Nível 16</span>
              {#each stateCase.titles as t (`${t.cat}-${t.name}`)}
                {#if t.cat === 'SITE'}
                  <span class="qa-pill site"><ShieldCheck size={12} /> {t.name}</span>
                {:else if t.cat === 'SCAN'}
                  <span class="qa-pill scan"><Users size={12} /> {t.name}</span>
                {:else}
                  <span class="qa-pill gold"><Crown size={12} /> {t.name}</span>
                {/if}
              {/each}
            </div>
            <div class="qa-meta-row">
              <span>@awerkori</span>
              <span>·</span>
              <span class="qa-xp"><Sparkles size={12} /> 13.215 XP</span>
            </div>
          </section>
        {/each}
      </div>
    {:else if mode === 'staff'}
      <section class="qa-card">
        <header class="qa-staff-header">
          <div>
            <span class="qa-eyebrow">EQUIPE · GESTÃO DA STAFF</span>
            <h1 class="qa-h1">Equipe, Moderação &amp; Liderança</h1>
            <p class="qa-sub">Hierarquia estrita: Líder &gt; Moderador &gt; Staff do Site.</p>
          </div>
          <button type="button" class="qa-btn-gold">+ Adicionar Membro à Staff</button>
        </header>

        <div class="qa-staff-grid">
          <article class="qa-staff-card leader">
            <div class="qa-staff-top">
              <div><strong>Awerkori</strong><span>@awerkori</span></div>
              <span class="qa-role-badge gold"><Crown size={12} /> Líder</span>
            </div>
            <p>Governança global, gestão de Moderadores e Staff do Site e auditoria.</p>
          </article>
          <article class="qa-staff-card">
            <div class="qa-staff-top">
              <div><strong>ModeradorQA</strong><span>@mod_nox</span></div>
              <span class="qa-role-badge blue"><ShieldCheck size={12} /> Moderador</span>
            </div>
            <p>Moderação comunitária e gestão limitada de Staff do Site.</p>
          </article>
          <article class="qa-staff-card">
            <div class="qa-staff-top">
              <div><strong>ThiagoSLKM</strong><span>@thiagoslkm</span></div>
              <span class="qa-role-badge purple">Staff do Site</span>
            </div>
            <p>Editorial, obras, capítulos e relatórios. Sem atribuição de cargos.</p>
          </article>
        </div>

        <div class="qa-audit-panel">
          <h2>Histórico de Auditoria</h2>
          <div class="qa-audit-row">
            <span><strong>@awerkori</strong> alterou cargo de <strong>@mod_nox</strong> → <em class="qa-chip">Moderador</em></span>
            <time>há 2 min</time>
          </div>
          <div class="qa-audit-row">
            <span><strong>@mod_nox</strong> atribuiu cargo a <strong>@thiagoslkm</strong> → <em class="qa-chip">Staff do Site</em></span>
            <time>há 1 min</time>
          </div>
        </div>
      </section>
    {:else}
      <section class="qa-card qa-toast-stage">
        <h1 class="qa-h1">Área de Leitura &amp; Notificações</h1>
        <p class="qa-sub">Simulação de viewport desktop/mobile com cabeçalho fixo e barra inferior móvel.</p>
        <div class="qa-reader-dummy">Conteúdo principal da página / leitor</div>
      </section>
    {/if}
  </main>

  {#if mode === 'toasts'}
    <nav class="qa-mobile-bottom" aria-label="Navegação Mobile">
      <span>Início</span>
      <span>Catálogo</span>
      <span>Ranking</span>
      <span>Perfil</span>
    </nav>
  {/if}
</div>

<XpProgressionToast />
<AchievementNotifier authenticated={false} />

<style>
  .qa-shell { min-height: 100vh; background: #07050c; color: #f8fafc; padding-bottom: 84px; }
  .qa-topbar { position: sticky; top: 0; z-index: 40; height: 58px; display: flex; align-items: center; justify-content: space-between; padding: 0 20px; background: rgba(12, 10, 20, 0.94); border-bottom: 1px solid rgba(255,255,255,0.08); }
  .qa-main { max-width: 1120px; margin: 0 auto; padding: 20px 16px; }
  .qa-card { background: rgba(16, 13, 27, 0.85); border: 1px solid rgba(255,255,255,0.08); border-radius: 16px; padding: 20px; }
  .qa-h1 { margin: 0 0 14px; font-size: 1.28rem; font-weight: 800; color: #fff; }
  .qa-sub { margin: 0 0 12px; font-size: .88rem; color: #94a3b8; }
  .qa-profiles-stack { display: flex; flex-direction: column; gap: 16px; }
  .qa-profile-header-box { background: rgba(16, 13, 27, 0.9); border: 1px solid rgba(255,255,255,0.09); border-radius: 14px; padding: 16px 18px; display: flex; flex-direction: column; gap: 8px; }
  .qa-case-label { font-size: .75rem; font-weight: 750; color: #94a3b8; text-transform: uppercase; letter-spacing: .04em; }
  .qa-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  .qa-display-name { font-size: 1.35rem; font-weight: 800; color: #c084fc; margin-right: 4px; }
  .qa-level-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px; font-size: .76rem; font-weight: 750; white-space: nowrap; flex-shrink: 0; }
  .qa-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px; font-size: .76rem; font-weight: 750; max-width: 100%; white-space: normal; overflow-wrap: anywhere; line-height: 1.25; }
  .qa-level-pill { background: rgba(139, 92, 246, .2); border: 1px solid rgba(167,139,250,.4); color: #ddd6fe; }
  .qa-pill.gold { background: rgba(223,194,141,.16); border: 1px solid rgba(223,194,141,.45); color: #f3d9a4; }
  .qa-pill.site { background: rgba(168,85,247,.18); border: 1px solid rgba(192,132,252,.45); color: #e9d5ff; }
  .qa-pill.scan { background: rgba(56,189,248,.16); border: 1px solid rgba(56,189,248,.42); color: #bae6fd; }
  .qa-meta-row { display: flex; align-items: center; gap: 8px; font-size: .84rem; color: #94a3b8; }
  .qa-xp { display: inline-flex; align-items: center; gap: 4px; color: #f3d9a4; font-weight: 700; }
  .qa-staff-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; margin-bottom: 16px; }
  .qa-eyebrow { font-size: .72rem; font-weight: 800; color: #dfc28d; letter-spacing: .08em; }
  .qa-btn-gold { padding: 10px 14px; border-radius: 10px; border: 0; background: linear-gradient(135deg, #dfc28d, #b89151); color: #0b0d14; font-weight: 800; font-size: .82rem; }
  .qa-staff-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .qa-staff-card { background: rgba(10,12,22,.8); border: 1px solid rgba(255,255,255,.08); border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
  .qa-staff-card.leader { border-color: rgba(223,194,141,.4); }
  .qa-staff-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .qa-staff-top div { display: flex; flex-direction: column; }
  .qa-staff-top span { font-size: .76rem; color: #94a3b8; }
  .qa-staff-card p { margin: 0; font-size: .8rem; color: #94a3b8; }
  .qa-role-badge { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; border-radius: 6px; font-size: .72rem; font-weight: 800; }
  .qa-role-badge.gold { background: rgba(223,194,141,.16); color: #dfc28d; border: 1px solid rgba(223,194,141,.32); }
  .qa-role-badge.blue { background: rgba(59,130,246,.16); color: #93c5fd; border: 1px solid rgba(59,130,246,.35); }
  .qa-role-badge.purple { background: rgba(167,139,250,.16); color: #c4b5fd; border: 1px solid rgba(167,139,250,.35); }
  .qa-audit-panel { background: rgba(8,10,18,.75); border: 1px solid rgba(255,255,255,.07); border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
  .qa-audit-panel h2 { margin: 0 0 4px; font-size: .95rem; font-weight: 800; }
  .qa-audit-row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; padding: 8px 10px; background: rgba(0,0,0,.28); border-radius: 8px; font-size: .8rem; }
  .qa-chip { font-style: normal; padding: 2px 7px; border-radius: 999px; background: rgba(139,92,246,.2); color: #ddd6fe; font-weight: 700; }
  .qa-reader-dummy { height: 280px; border-radius: 12px; border: 1px dashed rgba(255,255,255,.16); display: grid; place-items: center; color: #64748b; }
  .qa-mobile-bottom { display: none; }
  @media (max-width: 1024px) {
    .qa-mobile-bottom { position: fixed; bottom: 0; left: 0; right: 0; height: 60px; z-index: 50; display: grid; grid-template-columns: repeat(4, 1fr); place-items: center; background: rgba(12, 10, 20, 0.96); border-top: 1px solid rgba(255,255,255,.1); font-size: .78rem; font-weight: 700; color: #cbd5e1; }
  }
</style>
