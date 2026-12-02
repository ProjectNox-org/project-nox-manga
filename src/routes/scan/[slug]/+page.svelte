<script lang="ts">
  import ScanWorkspace from '../+page.svelte';
  let { data, form }: any = $props();
</script>

<ScanWorkspace {data} {form} />
