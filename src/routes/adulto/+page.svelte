<script lang="ts">
  import HomePageView from '$lib/components/HomePageView.svelte';

  let { data } = $props();
</script>

<HomePageView mode="ADULT" {data} />
