<script lang="ts">
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import { PageShell } from "#lib/components/page/index.ts";
  import LibraryActions from "#lib/components/library/LibraryActions.svelte";
  import LibraryList from "#lib/components/library/LibraryList.svelte";
  import LibraryTypeSwitch from "#lib/components/library/LibraryTypeSwitch.svelte";
  import MemoriesPanel from "#lib/components/library/memories/MemoriesPanel.svelte";
  import { DOC_LISTS, isDocType, libraryTypeMeta, parseLibraryType } from "#lib/components/library/library-types.ts";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const requested = $derived(page.url.searchParams.get("type"));
  const fleet = useFleetEngines();
  // Claude-native kinds are not offered while Claude is off; a stale link falls back to Skills.
  const type = $derived.by(() => {
    const parsed = parseLibraryType(requested);
    return libraryTypeMeta(parsed).claudeOnly && !$fleet.isEnabled("claude") ? "skills" : parsed;
  });

  let createOpen = $state(false);
  let importOpen = $state(false);
  /** One stored memory may let its owner write although the role does not; the list tells. */
  let canCreateMemory = $state(false);
  const canCreate = $derived(type === "memories" ? canCreateMemory : $authStore.can("content.manage"));

  // Agent rules is its own screen; `?type=agent-rules` is only a way to name it.
  $effect(() => {
    if (requested === "agent-rules") void goto(resolve("library/agent-rules"), { replace: true });
  });
  // `?dialog=new` opens the sheet once, but never what the button would not.
  $effect(() => {
    if (page.url.searchParams.get("dialog") !== "new") return;
    if (canCreate) createOpen = true;
    else if (isDocType(type)) toast.info(readOnlyReason("content.manage").replace("Changing this", `Creating a ${DOC_LISTS[type].singular}`));
    else return; // for memories only the loaded list says who may write one
    const url = new URL(page.url.href);
    url.searchParams.delete("dialog");
    void goto(url, { replace: true, reset: false });
  });
</script>

<PageShell title="Library" width="wide" inlineActions>
  {#snippet actions()}
    {#if type === "memories"}
      <LibraryActions singular="memory" {canCreate} onCreate={() => (createOpen = true)} />
    {:else if isDocType(type)}
      <LibraryActions singular={DOC_LISTS[type].singular} {canCreate} onCreate={() => (createOpen = true)} onImport={type === "skills" ? () => (importOpen = true) : undefined} />
    {/if}
  {/snippet}
  {#snippet subheader()}<LibraryTypeSwitch active={type} />{/snippet}
  {#key type}
    {#if type === "memories"}
      <MemoriesPanel bind:createOpen bind:canCreate={canCreateMemory} />
    {:else if isDocType(type)}
      <LibraryList config={DOC_LISTS[type]} bind:createOpen bind:importOpen />
    {/if}
  {/key}
</PageShell>
