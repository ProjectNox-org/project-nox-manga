<script lang="ts">
  import ReaderPage from '../../[id]/+page.svelte';
  let { data }: any = $props();
</script>

<ReaderPage {data} />
