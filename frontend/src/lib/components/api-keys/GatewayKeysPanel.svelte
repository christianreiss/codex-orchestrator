<script lang="ts">
  /** The Gateway keys tab of API keys: every issued key and the new-key dialog (`?dialog=new&engine=…`). */
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { toast } from "svelte-sonner";
  import { apiStateQuery } from "#lib/api/settings.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import type { ApiKeyEngine } from "#lib/api/types.ts";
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
    // The dialog's route needs keys.manage; a link does not open what the button would not.
    if (!$authStore.can("keys.manage")) {
      toast.info(readOnlyReason("keys.manage").replace("Changing this", "Creating a key"));
      clearDialogParam();
      return;
    }
    const requested = GATEWAY_SURFACES.find((entry) => entry.keys === page.url.searchParams.get("engine"))?.keys;
    if (requested) vendor = requested;
    openDialog(requested ?? "openai");
  });

  function clearDialogParam(): void {
    if (page.url.searchParams.get("dialog") !== "new") return;
    const url = new URL(page.url.href);
    url.searchParams.delete("dialog");
    url.searchParams.delete("engine");
    void goto(url, { replace: true, reset: false });
  }
</script>

<section id="api-keys" aria-label="Gateway keys" class="scroll-mt-20 space-y-3">
  {#if apiState.data?.disabled}
    <p role="status" class="text-body-sm text-warning">
      All API traffic is disabled. <a class="text-primary underline-offset-2 hover:underline" href={resolve("api-keys?tab=routing#service-availability")}>Turn it back on under Routing</a>.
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
