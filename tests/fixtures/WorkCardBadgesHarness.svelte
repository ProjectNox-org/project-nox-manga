<script lang="ts">
  import WorkCard from '$lib/components/WorkCard.svelte';
  import type { Work } from '$lib/types';

  const work = (
    id: string,
    title: string,
    kind: string,
    featured: boolean,
    status: string,
    year: number
  ): Work => ({
    id,
    slug: id,
    title,
    aliases: [],
    synopsis: '',
    description: '',
    author: 'QA',
    artist: 'QA',
    kind,
    status,
    year,
    age_rating: 0,
    published: true,
    featured,
    cover_id: null,
    updated_at: '2026-11-29T00:00:00.000Z',
    created_at: '2026-11-29T00:00:00.000Z',
    views_total: 0
  });

  const library: Work[] = [
    {
      ...work('qa-featured-manhwa', 'Crônicas do Eclipse Lunar', 'MANHWA', true, 'ONGOING', 2026),
      views_total: 999_999
    },
    work('qa-manhwa', 'Observatório das Estrelas Partidas', 'MANGA', false, 'COMPLETED', 2025)
  ];

  const favorites: Work[] = [
    {
      ...work('qa-featured-webtoon', 'Coração de Ferro', 'WEBTOON', true, 'ONGOING', 2026),
      views_total: 1_234_567
    },
    work('qa-manhua', 'A Última Biblioteca', 'MANHUA', false, 'COMPLETED', 2024)
  ];
</script>

<main class="qa-shell">
  <section class="qa-section" data-section="library">
    <h2>Minha Biblioteca (2)</h2>
    <div class="works-grid">
      {#each library as item (item.id)}<WorkCard work={item} />{/each}
    </div>
  </section>

  <section class="qa-section" data-section="favorites">
    <h2>Favoritos (2)</h2>
    <div class="works-grid">
      {#each favorites as item (item.id)}<WorkCard work={item} />{/each}
    </div>
  </section>
</main>

<style>
  .qa-shell {
    display: flex;
    flex-direction: column;
    gap: 24px;
    padding: 24px;
  }

  .qa-section {
    background: #0d0a15;
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 16px;
    padding: 20px;
  }

  .qa-section h2 {
    margin: 0 0 16px;
    color: #f5f0ff;
    font-size: 20px;
  }

  /* Mirrors the profile works grid in src/routes/me/+page.svelte. */
  .works-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 16px;
  }

  @media (max-width: 639px) {
    .qa-shell {
      padding: 12px;
    }

    .qa-section {
      padding: 12px;
    }

    .works-grid {
      grid-template-columns: 1fr;
    }
  }
</style>
