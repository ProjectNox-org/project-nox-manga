<script lang="ts">
  import HomePageView from '$lib/components/HomePageView.svelte';
  import type { HomeSnapshot } from '$lib/home-snapshot';
  import type { Snapshot } from './$types';

  let { data } = $props();
  let viewRef: HomePageView | null = $state(null);

  export const snapshot: Snapshot<HomeSnapshot | null> = {
    capture: () => viewRef?.captureSnapshot() ?? null,
    restore: (value) => {
      void viewRef?.restoreSnapshot(value);
    }
  };
</script>

<HomePageView bind:this={viewRef} mode="NORMAL" {data} />
