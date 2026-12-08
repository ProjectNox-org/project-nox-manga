<script lang="ts">
  import { onMount } from 'svelte';
  import { Search, X, Clock, Smile, Heart, Hand, Flame, Cat, Flag } from '@lucide/svelte';

  type EmojiEntry = {
    e: string;
    n: string;
    k: string;
    skin?: boolean;
  };

  type EmojiCategory = {
    id: string;
    label: string;
    items: EmojiEntry[];
  };

  let {
    onselect,
    onclose,
    mode = 'insert',
    align = 'left'
  }: {
    onselect: (emoji: string) => void;
    onclose?: () => void;
    mode?: 'insert' | 'reaction';
    align?: 'left' | 'right';
  } = $props();

  const RECENT_STORAGE_KEY = 'nox:recent-emojis';
  const SKIN_TONE_KEY = 'nox:emoji-skin-tone';
  const MAX_RECENT = 24;

  const SKIN_TONES = [
    { id: '', label: 'Padrão', swatch: '🖐️' },
    { id: '\u{1F3FB}', label: 'Claro', swatch: '🖐🏻' },
    { id: '\u{1F3FC}', label: 'Médio-claro', swatch: '🖐🏼' },
    { id: '\u{1F3FD}', label: 'Médio', swatch: '🖐🏽' },
    { id: '\u{1F3FE}', label: 'Médio-escuro', swatch: '🖐🏾' },
    { id: '\u{1F3FF}', label: 'Escuro', swatch: '🖐🏿' }
  ] as const;

  const CATEGORIES: EmojiCategory[] = [
    {
      id: 'faces',
      label: 'Rostos & Emoções',
      items: [
        { e: '😀', n: 'Sorriso grande', k: 'feliz sorriso grin happy' },
        { e: '😄', n: 'Sorriso alegre', k: 'alegre feliz smile' },
        { e: '😁', n: 'Sorriso radiante', k: 'dentes feliz' },
        { e: '😂', n: 'Rindo às lágrimas', k: 'riso rindo lol kkk' },
        { e: '🤣', n: 'Rolando de rir', k: 'riso gargalhada rofl kkk' },
        { e: '😊', n: 'Tímido feliz', k: 'fofo feliz blush' },
        { e: '😇', n: 'Anjinho', k: 'anjo inocente angel' },
        { e: '🥰', n: 'Apaixonado', k: 'amor coracoes love' },
        { e: '😍', n: 'Olhos de coração', k: 'amor apaixonado heart eyes' },
        { e: '🤩', n: 'Maravilhado', k: 'estrelas incrivel hype' },
        { e: '😘', n: 'Beijo', k: 'beijo kiss amor' },
        { e: '😜', n: 'Piscando língua', k: 'brincalhao lingua wink' },
        { e: '🤪', n: 'Maluco', k: 'doido zany meme' },
        { e: '😎', n: 'Estiloso', k: 'oculos cool mito' },
        { e: '🤓', n: 'Nerd', k: 'oculos nerd otaku' },
        { e: '🧐', n: 'Analítico', k: 'monoculo curioso pensar' },
        { e: '🤔', n: 'Pensando', k: 'pensar duvida hmm' },
        { e: '🤨', n: 'Desconfiado', k: 'suspeito sobrancelha sus' },
        { e: '😏', n: 'Sorriso maroto', k: 'smirk malicia' },
        { e: '😌', n: 'Aliviado', k: 'paz calmo' },
        { e: '😴', n: 'Dormindo', k: 'sono zzz' },
        { e: '🤯', n: 'Mente explodida', k: 'choque plot twist mind blown' },
        { e: '😮', n: 'Surpreso', k: 'chocado uau omg' },
        { e: '😱', n: 'Chocado', k: 'grito susto terror' },
        { e: '😳', n: 'Corado', k: 'vergonha timido chocado' },
        { e: '🥺', n: 'Olhos brilhando', k: 'pidonho fofo please' },
        { e: '🥹', n: 'Emocionado', k: 'lagrimas emocao lindo' },
        { e: '😢', n: 'Chorando', k: 'triste lagrima sad' },
        { e: '😭', n: 'Aos prantos', k: 'chorar muito triste drama' },
        { e: '😤', n: 'Indignado', k: 'raiva bufando' },
        { e: '😡', n: 'Furioso', k: 'raiva bravo odio angry' },
        { e: '🤬', n: 'Xingando', k: 'muito bravo raiva' },
        { e: '🤡', n: 'Palhaço', k: 'palhaco clown meme' },
        { e: '💀', n: 'Caveira', k: 'morri rindo morte skull' },
        { e: '🫠', n: 'Derretendo', k: 'vergonha calor derreter' },
        { e: '🫡', n: 'Saudação', k: 'respeito continencia salute' }
      ]
    },
    {
      id: 'hands',
      label: 'Mãos & Gestos',
      items: [
        { e: '👍', n: 'Joinha', k: 'ok bom curti thumbs up', skin: true },
        { e: '👎', n: 'Desaprovo', k: 'ruim nao thumbs down', skin: true },
        { e: '👏', n: 'Palmas', k: 'aplausos parabens clap', skin: true },
        { e: '🙌', n: 'Mãos para cima', k: 'comemorar gloria', skin: true },
        { e: '🙏', n: 'Gratidão / Por favor', k: 'rezar obrigado amem pray', skin: true },
        { e: '🤝', n: 'Aperto de mãos', k: 'acordo parceria', skin: true },
        { e: '🫶', n: 'Coração com as mãos', k: 'amor carinho heart hands', skin: true },
        { e: '✌️', n: 'Paz e amor', k: 'vitoria paz peace', skin: true },
        { e: '🤞', n: 'Dedos cruzados', k: 'sorte torcendo', skin: true },
        { e: '🤟', n: 'Te amo', k: 'rock amor', skin: true },
        { e: '👌', n: 'Perfeito', k: 'ok perfeito', skin: true },
        { e: '🤌', n: 'Mão italiana', k: 'chef kiss perfeito', skin: true },
        { e: '💪', n: 'Força', k: 'forte musculo anime', skin: true },
        { e: '👋', n: 'Tchau / Oi', k: 'acenar ola tchau', skin: true },
        { e: '🤙', n: 'Suave', k: 'shaka tranquilo', skin: true },
        { e: '☝️', n: 'Atenção', k: 'ideia dedo cima', skin: true },
        { e: '✍️', n: 'Escrevendo', k: 'nota texto autor', skin: true },
        { e: '🫂', n: 'Abraço', k: 'abraco carinho conforto' }
      ]
    },
    {
      id: 'hearts',
      label: 'Corações & Símbolos',
      items: [
        { e: '❤️', n: 'Coração vermelho', k: 'amor coracao heart like' },
        { e: '🩷', n: 'Coração rosa', k: 'rosa amor fofo' },
        { e: '💜', n: 'Coração roxo', k: 'roxo nox amor' },
        { e: '💙', n: 'Coração azul', k: 'azul amor' },
        { e: '🖤', n: 'Coração preto', k: 'preto dark gotico' },
        { e: '🤍', n: 'Coração branco', k: 'branco puro' },
        { e: '❤️‍🔥', n: 'Coração em chamas', k: 'paixao fogo amor' },
        { e: '💔', n: 'Coração partido', k: 'triste dor fim' },
        { e: '💯', n: 'Cem por cento', k: 'perfeito 100 nota' },
        { e: '💢', n: 'Veia de raiva', k: 'anime raiva bravo' },
        { e: '💥', n: 'Explosão', k: 'impacto luta boom' },
        { e: '💫', n: 'Tonto / Estrela', k: 'estrela magia' },
        { e: '💬', n: 'Balão de fala', k: 'comentario falar' },
        { e: '✅', n: 'Confirmado', k: 'check certo ok' },
        { e: '❌', n: 'Errado', k: 'x erro nao' },
        { e: '⚠️', n: 'Alerta', k: 'aviso spoiler perigo' }
      ]
    },
    {
      id: 'hype',
      label: 'Fogo & Diversão',
      items: [
        { e: '🔥', n: 'Fogo', k: 'fogo fire hype insano quente' },
        { e: '✨', n: 'Brilhos', k: 'brilho magia estrelas' },
        { e: '⭐', n: 'Estrela', k: 'favorito nota estrela' },
        { e: '🌟', n: 'Estrela brilhante', k: 'destaque incrivel' },
        { e: '⚡', n: 'Raio', k: 'energia rapido choque' },
        { e: '👑', n: 'Coroa', k: 'rei rainha goat melhor' },
        { e: '🏆', n: 'Troféu', k: 'campeao vitoria' },
        { e: '🎉', n: 'Festa', k: 'parabens comemoracao' },
        { e: '🎭', n: 'Drama', k: 'teatro plot atuacao' },
        { e: '⚔️', n: 'Espadas', k: 'batalha luta acao' },
        { e: '🛡️', n: 'Escudo', k: 'defesa protecao' },
        { e: '🪄', n: 'Varinha mágica', k: 'magia fantasia' },
        { e: '📖', n: 'Livro aberto', k: 'manga leitura capitulo' },
        { e: '🎨', n: 'Arte', k: 'desenho traco painel' },
        { e: '🎵', n: 'Música', k: 'som ost abertura' },
        { e: '🍿', n: 'Pipoca', k: 'assistindo trecho Treta' }
      ]
    },
    {
      id: 'nature',
      label: 'Animais & Comida',
      items: [
        { e: '🐱', n: 'Gato', k: 'gato neko fofo' },
        { e: '🐶', n: 'Cachorro', k: 'cachorro dog' },
        { e: '🦊', n: 'Raposa', k: 'raposa kitsune' },
        { e: '🐺', n: 'Lobo', k: 'lobo fera' },
        { e: '🐉', n: 'Dragão', k: 'dragao fantasia' },
        { e: '🦋', n: 'Borboleta', k: 'borboleta beleza' },
        { e: '🌸', n: 'Flor de cerejeira', k: 'sakura cerejeira anime' },
        { e: '🌹', n: 'Rosa', k: 'flor romance' },
        { e: '🌙', n: 'Lua crescente', k: 'noite lua' },
        { e: '☀️', n: 'Sol', k: 'dia sol luz' },
        { e: '☕', n: 'Café', k: 'cafe leitura pausa' },
        { e: '🍜', n: 'Lámen', k: 'ramen comida anime' },
        { e: '🍙', n: 'Onigiri', k: 'bolinho arroz japao' },
        { e: '🍡', n: 'Dango', k: 'doce japao' },
        { e: '🍰', n: 'Bolo', k: 'festa aniversario doce' },
        { e: '🍓', n: 'Morango', k: 'fruta doce' }
      ]
    },
    {
      id: 'flags',
      label: 'Bandeiras & Objetos',
      items: [
        { e: '🇧🇷', n: 'Brasil', k: 'brasil br pt' },
        { e: '🇵🇹', n: 'Portugal', k: 'portugal pt' },
        { e: '🇯🇵', n: 'Japão', k: 'japao manga anime jp' },
        { e: '🇰🇷', n: 'Coreia do Sul', k: 'coreia manhwa webtoon kr' },
        { e: '🇨🇳', n: 'China', k: 'china manhua' },
        { e: '🇺🇸', n: 'EUA', k: 'estados unidos en' },
        { e: '🏴‍☠️', n: 'Pirata', k: 'pirata aventura' },
        { e: '🚀', n: 'Foguete', k: 'subindo hype' },
        { e: '💎', n: 'Diamante', k: 'joia raro obra prima' },
        { e: '🔮', n: 'Bola de cristal', k: 'teoria previsao' },
        { e: '🕯️', n: 'Vela', k: 'luto suspense' },
        { e: '📌', n: 'Alfinete', k: 'fixado importante' }
      ]
    }
  ];

  const ALL_EMOJIS = CATEGORIES.flatMap((c) => c.items);

  let searchQuery = $state('');
  let activeCategory = $state<string>('faces');
  let recentEmojis = $state<string[]>([]);
  let selectedSkinTone = $state<string>('');
  let showToneMenu = $state(false);
  let searchInputRef = $state<HTMLInputElement>();

  onMount(() => {
    try {
      const rawRecent = localStorage.getItem(RECENT_STORAGE_KEY);
      if (rawRecent) {
        const parsed = JSON.parse(rawRecent);
        if (Array.isArray(parsed)) {
          recentEmojis = parsed.filter((x) => typeof x === 'string' && x.length > 0).slice(0, MAX_RECENT);
          if (recentEmojis.length > 0) activeCategory = 'recent';
        }
      }
      const savedTone = localStorage.getItem(SKIN_TONE_KEY);
      if (savedTone && SKIN_TONES.some((t) => t.id === savedTone)) {
        selectedSkinTone = savedTone;
      }
    } catch {
      // Ignore storage access errors in restricted environments
    }
  });

  function applySkinTone(emoji: string, supportsSkin?: boolean): string {
    if (!supportsSkin || !selectedSkinTone) return emoji;
    // Strip Variation Selector-16 before appending skin tone modifier for ZWJ/base emojis like ✌️ or ☝️
    const clean = emoji.replace(/\uFE0F/g, '');
    if (clean.includes('\u200D')) {
      return clean;
    }
    return clean + selectedSkinTone;
  }

  function recordRecent(emoji: string) {
    const next = [emoji, ...recentEmojis.filter((e) => e !== emoji)].slice(0, MAX_RECENT);
    recentEmojis = next;
    try {
      localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
  }

  function pickSkinTone(toneId: string) {
    selectedSkinTone = toneId;
    showToneMenu = false;
    try {
      localStorage.setItem(SKIN_TONE_KEY, toneId);
    } catch {
      // Ignore storage quota errors
    }
  }

  function handleSelect(emoji: string) {
    recordRecent(emoji);
    onselect(emoji);
  }

  function fold(text: string): string {
    return (text || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  let filteredItems = $derived.by<EmojiEntry[]>(() => {
    const q = fold(searchQuery.trim());
    if (q) {
      return ALL_EMOJIS.filter((item) => fold(`${item.n} ${item.k} ${item.e}`).includes(q));
    }
    if (activeCategory === 'recent') {
      return recentEmojis.map((e) => {
        const known = ALL_EMOJIS.find((item) => item.e === e);
        return known || { e, n: 'Recente', k: '' };
      });
    }
    return CATEGORIES.find((c) => c.id === activeCategory)?.items || CATEGORIES[0].items;
  });

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onclose?.();
    }
  }
</script>

<div
  class="nox-emoji-picker"
  class:align-right={align === 'right'}
  role="dialog"
  tabindex="-1"
  aria-label={mode === 'reaction' ? 'Selecionar emoji de reação' : 'Selecionar emoji'}
  onkeydown={handleKeydown}
>
  <div class="picker-header">
    <div class="search-box">
      <Search size={13} class="search-icon" />
      <input
        bind:this={searchInputRef}
        bind:value={searchQuery}
        type="search"
        placeholder="Buscar emoji (ex: fogo, riso, amor)…"
        class="search-input"
        aria-label="Buscar emoji"
      />
      {#if searchQuery}
        <button type="button" class="clear-btn" onclick={() => (searchQuery = '')} aria-label="Limpar busca">
          <X size={12} />
        </button>
      {/if}
    </div>

    <div class="tone-wrap">
      <button
        type="button"
        class="tone-trigger"
        onclick={() => (showToneMenu = !showToneMenu)}
        title="Tom de pele"
        aria-label="Escolher tom de pele"
        aria-expanded={showToneMenu}
      >
        <span>{SKIN_TONES.find((t) => t.id === selectedSkinTone)?.swatch || '🖐️'}</span>
      </button>
      {#if showToneMenu}
        <div class="tone-popover" role="menu" aria-label="Tons de pele">
          {#each SKIN_TONES as tone (tone.id)}
            <button
              type="button"
              class="tone-option"
              class:active={selectedSkinTone === tone.id}
              onclick={() => pickSkinTone(tone.id)}
              title={tone.label}
              aria-label={tone.label}
            >
              {tone.swatch}
            </button>
          {/each}
        </div>
      {/if}
    </div>

    {#if onclose}
      <button type="button" class="close-btn" onclick={onclose} aria-label="Fechar seletor de emojis">
        <X size={14} />
      </button>
    {/if}
  </div>

  {#if !searchQuery}
    <div class="category-tabs" role="tablist" aria-label="Categorias de emoji">
      {#if recentEmojis.length > 0}
        <button
          type="button"
          class="cat-tab"
          class:active={activeCategory === 'recent'}
          onclick={() => (activeCategory = 'recent')}
          role="tab"
          aria-selected={activeCategory === 'recent'}
          title="Recentes"
        >
          <Clock size={14} />
        </button>
      {/if}
      <button
        type="button"
        class="cat-tab"
        class:active={activeCategory === 'faces'}
        onclick={() => (activeCategory = 'faces')}
        role="tab"
        aria-selected={activeCategory === 'faces'}
        title="Rostos & Emoções"
      >
        <Smile size={14} />
      </button>
      <button
        type="button"
        class="cat-tab"
        class:active={activeCategory === 'hands'}
        onclick={() => (activeCategory = 'hands')}
        role="tab"
        aria-selected={activeCategory === 'hands'}
        title="Mãos & Gestos"
      >
        <Hand size={14} />
      </button>
      <button
        type="button"
        class="cat-tab"
        class:active={activeCategory === 'hearts'}
        onclick={() => (activeCategory = 'hearts')}
        role="tab"
        aria-selected={activeCategory === 'hearts'}
        title="Corações & Símbolos"
      >
        <Heart size={14} />
      </button>
      <button
        type="button"
        class="cat-tab"
        class:active={activeCategory === 'hype'}
        onclick={() => (activeCategory = 'hype')}
        role="tab"
        aria-selected={activeCategory === 'hype'}
        title="Fogo & Diversão"
      >
        <Flame size={14} />
      </button>
      <button
        type="button"
        class="cat-tab"
        class:active={activeCategory === 'nature'}
        onclick={() => (activeCategory = 'nature')}
        role="tab"
        aria-selected={activeCategory === 'nature'}
        title="Animais & Comida"
      >
        <Cat size={14} />
      </button>
      <button
        type="button"
        class="cat-tab"
        class:active={activeCategory === 'flags'}
        onclick={() => (activeCategory = 'flags')}
        role="tab"
        aria-selected={activeCategory === 'flags'}
        title="Bandeiras & Objetos"
      >
        <Flag size={14} />
      </button>
    </div>
  {/if}

  <div class="picker-body">
    <div class="category-heading">
      {#if searchQuery}
        Resultados ({filteredItems.length})
      {:else if activeCategory === 'recent'}
        Recentes
      {:else}
        {CATEGORIES.find((c) => c.id === activeCategory)?.label}
      {/if}
    </div>

    {#if filteredItems.length === 0}
      <div class="empty-state">Nenhum emoji encontrado para "{searchQuery}".</div>
    {:else}
      <div class="emoji-grid" role="grid">
        {#each filteredItems as item, idx (`${item.e}-${idx}`)}
          {@const rendered = applySkinTone(item.e, item.skin)}
          <button
            type="button"
            class="emoji-cell"
            onclick={() => handleSelect(rendered)}
            title={item.n}
            aria-label={item.n}
          >
            <span>{rendered}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>
</div>

<style>
  .nox-emoji-picker {
    position: relative;
    width: min(336px, calc(100vw - 24px));
    max-width: 100%;
    background: rgba(16, 17, 26, 0.98);
    border: 1px solid rgba(168, 85, 247, 0.3);
    border-radius: 12px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65), 0 0 20px rgba(168, 85, 247, 0.14);
    color: #f8fafc;
    overflow: hidden;
    z-index: 60;
    backdrop-filter: blur(12px);
    box-sizing: border-box;
  }

  .nox-emoji-picker.align-right {
    margin-left: auto;
  }

  .picker-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 10px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(10, 11, 18, 0.9);
  }

  .search-box {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    padding: 4px 8px;
  }

  .search-box :global(.search-icon) {
    color: #94a3b8;
    flex-shrink: 0;
  }

  .search-input {
    width: 100%;
    min-width: 0;
    background: transparent;
    border: none;
    color: #f8fafc;
    font-size: 12px;
    outline: none;
  }

  .search-input::placeholder {
    color: #64748b;
  }

  .clear-btn,
  .close-btn,
  .tone-trigger {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    min-height: 32px;
    border-radius: 7px;
    border: 1px solid rgba(255, 255, 255, 0.1);
    background: rgba(255, 255, 255, 0.05);
    color: #cbd5e1;
    cursor: pointer;
    flex-shrink: 0;
    touch-action: manipulation;
  }

  .clear-btn {
    min-width: 22px;
    min-height: 22px;
    border: none;
    background: transparent;
  }

  .tone-wrap {
    position: relative;
  }

  .tone-popover {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    display: flex;
    gap: 4px;
    padding: 5px;
    background: #141624;
    border: 1px solid rgba(168, 85, 247, 0.35);
    border-radius: 9px;
    box-shadow: 0 8px 20px rgba(0, 0, 0, 0.7);
    z-index: 70;
  }

  .tone-option {
    min-width: 30px;
    min-height: 30px;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    font-size: 16px;
    cursor: pointer;
  }

  .tone-option.active,
  .tone-option:hover {
    background: rgba(168, 85, 247, 0.22);
    border-color: rgba(168, 85, 247, 0.45);
  }

  .category-tabs {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 2px;
    padding: 5px 8px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    background: rgba(14, 15, 24, 0.75);
    overflow-x: auto;
  }

  .cat-tab {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 1;
    min-width: 34px;
    min-height: 34px;
    border-radius: 7px;
    border: none;
    background: transparent;
    color: #94a3b8;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease;
    touch-action: manipulation;
  }

  .cat-tab:hover {
    background: rgba(255, 255, 255, 0.07);
    color: #e2e8f0;
  }

  .cat-tab.active {
    background: rgba(168, 85, 247, 0.22);
    color: #e9d5ff;
  }

  .picker-body {
    max-height: 220px;
    overflow-y: auto;
    padding: 8px 10px 10px;
    scrollbar-width: thin;
    scrollbar-color: rgba(168, 85, 247, 0.35) transparent;
  }

  .category-heading {
    font-size: 10.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #94a3b8;
    margin-bottom: 6px;
  }

  .emoji-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(36px, 1fr));
    gap: 4px;
  }

  .emoji-cell {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 36px;
    min-height: 36px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    font-size: 20px;
    line-height: 1;
    cursor: pointer;
    transition: transform 0.1s ease, background-color 0.12s ease;
    touch-action: manipulation;
  }

  .emoji-cell:hover,
  .emoji-cell:focus-visible {
    background: rgba(168, 85, 247, 0.2);
    border-color: rgba(168, 85, 247, 0.35);
    transform: scale(1.1);
  }

  .empty-state {
    padding: 20px 8px;
    text-align: center;
    font-size: 12px;
    color: #94a3b8;
  }

  @media (max-width: 768px) {
    .nox-emoji-picker {
      width: 100%;
      max-width: 100%;
      border-radius: 12px;
    }
    .picker-body {
      max-height: min(44dvh, 260px);
    }
    .emoji-grid {
      grid-template-columns: repeat(auto-fill, minmax(38px, 1fr));
    }
    .emoji-cell {
      min-height: 40px;
      font-size: 22px;
    }
    .tone-popover {
      max-width: calc(100vw - 32px);
      overflow-x: auto;
    }
  }
</style>
