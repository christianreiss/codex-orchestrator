<script lang="ts">
  /** The Gateway keys tab of API keys: every issued key and the new-key dialog (`?dialog=new&engine=…`). */
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { base } from "$app/paths";
  import { apiStateQuery } from "$lib/api/settings";
  import type { ApiKeyEngine } from "$lib/api/types";
  import KeysList from "./KeysList.svelte";
  import NewKeyDialog from "./NewKeyDialog.svelte";
  import { GATEWAY_SURFACES } from "./gateway-model";

  let { vendor = $bindable("all") }: { vendor?: ApiKeyEngine | "all" } = $props();

  const apiState = apiStateQuery();
  let dialogOpen = $state(false);
  let dialogEngine = $state<ApiKeyEngine>("openai");

  function openDialog(engine?: ApiKeyEngine) {
    dialogEngine = engine ?? (vendor === "all" ? "openai" : vendor);
    dialogOpen = true;
  }

  // `?dialog=new&engine=…` deep link.
  $effect(() => {
    if (page.url.searchParams.get("dialog") !== "new") return;
    const requested = GATEWAY_SURFACES.find((entry) => entry.keys === page.url.searchParams.get("engine"))?.keys;
    if (requested) vendor = requested;
    openDialog(requested ?? "openai");
  });

  function clearDialogParam(): void {
    if (page.url.searchParams.get("dialog") !== "new") return;
    const url = new URL(page.url);
    url.searchParams.delete("dialog");
    url.searchParams.delete("engine");
    void goto(url, { replaceState: true, keepFocus: true, noScroll: true });
  }
</script>

<section id="api-keys" aria-label="Gateway keys" class="scroll-mt-20 space-y-3">
  {#if $apiState.data?.disabled}
    <p role="status" class="text-body-sm text-warning">
      All API traffic is disabled. <a class="text-primary underline-offset-2 hover:underline" href={`${base}/api-keys?tab=routing#service-availability`}>Turn it back on under Routing</a>.
    </p>
  {/if}
  <KeysList bind:vendor onCreate={() => openDialog()} />
</section>

<NewKeyDialog
  bind:open={dialogOpen}
  defaultEngine={dialogEngine}
  onOpenChange={(next) => {
    dialogOpen = next;
    if (!next) clearDialogParam();
  }}
/>
