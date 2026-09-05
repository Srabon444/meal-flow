<script lang="ts">
  import { page } from '$app/state';
  import HistoryList from '$lib/components/HistoryList.svelte';
</script>

<HistoryList userId={page.data.profile?.id} />
