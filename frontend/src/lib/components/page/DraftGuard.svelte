<script lang="ts">
  /** Unsaved work on this page: leaving it asks first (INT-3). `preserveOnSamePath` for a draft that survives a change of the address on its own page. */
  import { beforeNavigate } from "$app/navigation";
  import { holdNavigation, leavingAgreed } from "#lib/utils/discard.svelte.ts";
  let { dirty = false, preserveOnSamePath = false }: { dirty?: boolean; preserveOnSamePath?: boolean } = $props();
  beforeNavigate((navigation) => {
    if (!dirty || (navigation.shallow && navigation.type === "goto")) return;
    if (preserveOnSamePath && !navigation.willUnload && navigation.from?.url.pathname === navigation.to?.url.pathname) return;
    holdNavigation(navigation);
  });
</script>
<svelte:window onbeforeunload={(event) => { if (dirty && !leavingAgreed()) { event.preventDefault(); event.returnValue = ""; } }} />
