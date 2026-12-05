<script lang="ts">
  import { onMount } from 'svelte';
  import WorkPage from '../../src/routes/obra/[slug]/+page.svelte';
  import ReaderRoute from '../../src/routes/ler/[id]/+page.svelte';

  type Scenario = 'multi' | 'single' | 'empty' | 'null-progress';

  const WORK_ID = '11111111-1111-4111-8111-111111111111';
  const CH1_ID = '22222222-2222-4222-8222-222222222222';
  const CH2_ID = '33333333-3333-4333-8333-333333333333';

  const baseWork = {
    id: WORK_ID,
    slug: 'obra-regressao',
    title: 'Obra de Regressão',
    synopsis: 'Obra para validação de navegação entre obra e leitor.',
    description: '',
    cover_id: null,
    kind: 'MANGA',
    status: 'ONGOING',
    year: 2026,
    author: 'Autor',
    artist: 'Artista',
    aliases: [],
    content_rating: 'GENERAL',
    age_rating: null,
    featured: false,
    published: true,
    updated_at: '2026-11-29T00:00:00Z'
  };

  const ch1 = {
    id: CH1_ID,
    work_id: WORK_ID,
    number: '1',
    display_number: '1',
    canonical_chapter_key: 'pt-br|default|chapter|1|-',
    chapter_order_key: 'n|000000000001|000000000000||',
    chapter_kind: 'chapter',
    edition: 'default',
    language: 'pt-BR',
    title: 'Primeiro Capítulo',
    published_at: '2026-11-28T00:00:00Z',
    views_total: 10,
    works: baseWork
  };

  const ch2 = {
    id: CH2_ID,
    work_id: WORK_ID,
    number: '2',
    display_number: '2',
    canonical_chapter_key: 'pt-br|default|chapter|2|-',
    chapter_order_key: 'n|000000000002|000000000000||',
    chapter_kind: 'chapter',
    edition: 'default',
    language: 'pt-BR',
    title: 'Segundo Capítulo',
    published_at: '2026-11-29T00:00:00Z',
    views_total: 20,
    works: baseWork
  };

  function makeWorkData(scenario: Scenario) {
    const chapters =
      scenario === 'empty'
        ? []
        : scenario === 'single'
          ? [ch1]
          : [ch2, ch1];

    const progress =
      scenario === 'null-progress'
        ? [{ chapter_id: null, page: 1, completed_at: null }, { chapter_id: 'null', page: 1, completed_at: null }]
        : [];

    return {
      work: baseWork,
      chapters,
      tags: [{ id: 'tag-1', name: 'Ação', slug: 'acao' }],
      scans: [],
      metrics: { readers: 5 },
      progress,
      profile: null,
      library: null,
      likesCount: 0,
      viewerHasLiked: false,
      comments: [],
      rating: { average: null, count: 0, userRating: null, distribution: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
      metaImage: '/brand/nox-symbol.webp',
      canonical: 'https://nox.invalid/obra/obra-regressao',
      structuredData: '{}'
    };
  }

  function makeReaderData(chapterId: string, scenario: Scenario) {
    const chapters = scenario === 'single' ? [ch1] : [ch1, ch2];
    // Reader links are /ler/<obra>/<capitulo-N> since #208; accept both id and slug path.
    const index = chapters.findIndex((c) => c.id === chapterId || chapterId.endsWith(`/capitulo-${c.number}`));
    const chapter = chapters[index >= 0 ? index : 0];
    return {
      chapter,
      pages: [
        { position: 1, media_id: '55555555-5555-4555-8555-555555555551', width: 800, height: 1200 },
        { position: 2, media_id: '55555555-5555-4555-8555-555555555552', width: 800, height: 1200 }
      ],
      previous: index > 0 ? chapters[index - 1] : null,
      next: index >= 0 && index < chapters.length - 1 ? chapters[index + 1] : null,
      siblings: chapters,
      progress: null,
      comments: [],
      scans: [],
      preview: false,
      user: null,
      profile: null,
      mediaBaseUrl: ''
    };
  }

  const initialScenario = (typeof window !== 'undefined'
    ? (new URLSearchParams(window.location.search).get('scenario') as Scenario) || 'multi'
    : 'multi');

  let scenario = $state<Scenario>(initialScenario);
  let activeView = $state<'work' | 'reader'>('work');
  let activeChapterId = $state<string>(CH1_ID);

  function syncFromLocation() {
    const params = new URLSearchParams(window.location.search);
    const view = params.get('view');
    const ch = params.get('ch');
    if (view === 'reader' && ch) {
      activeView = 'reader';
      activeChapterId = ch;
    } else {
      activeView = 'work';
    }
  }

  function handleContainerClick(event: MouseEvent) {
    const anchor = (event.target as HTMLElement | null)?.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (href.startsWith('/ler/')) {
      event.preventDefault();
      const chId = href.slice('/ler/'.length).split(/[?#]/)[0];
      activeChapterId = chId;
      activeView = 'reader';
      history.pushState({ view: 'reader', ch: chId }, '', `/regression-harness?scenario=${scenario}&view=reader&ch=${chId}`);
    } else if (href.startsWith('/obra/')) {
      event.preventDefault();
      activeView = 'work';
      history.pushState({ view: 'work' }, '', `/regression-harness?scenario=${scenario}`);
    }
  }

  onMount(() => {
    window.addEventListener('popstate', syncFromLocation);
    (window as any).__regressionHarness = {
      setScenario: (next: Scenario) => {
        scenario = next;
        activeView = 'work';
      },
      openReader: (chId: string) => {
        activeChapterId = chId;
        activeView = 'reader';
        history.pushState({ view: 'reader', ch: chId }, '', `/regression-harness?scenario=${scenario}&view=reader&ch=${chId}`);
      }
    };
    return () => {
      window.removeEventListener('popstate', syncFromLocation);
      delete (window as any).__regressionHarness;
    };
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div onclick={handleContainerClick}>
  {#if activeView === 'work'}
    <WorkPage data={makeWorkData(scenario) as any} />
  {:else}
    <ReaderRoute data={makeReaderData(activeChapterId, scenario) as any} />
  {/if}
</div>
