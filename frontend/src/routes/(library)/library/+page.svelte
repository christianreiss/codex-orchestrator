<script lang="ts">
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { PageShell } from "#lib/components/page/index.ts";
  import LibraryList from "#lib/components/library/LibraryList.svelte";
  import LibraryTypeSwitch from "#lib/components/library/LibraryTypeSwitch.svelte";
  import MemoriesPanel from "#lib/components/library/memories/MemoriesPanel.svelte";
  import { DOC_LISTS, isDocType, libraryTypeMeta, parseLibraryType } from "#lib/components/library/library-types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  const requested = $derived(page.url.searchParams.get("type"));
  const fleet = useFleetEngines();
  // Claude-native types are not offered while Claude is off; a stale link falls back to Skills.
  const type = $derived.by(() => {
    const parsed = parseLibraryType(requested);
    return libraryTypeMeta(parsed).claudeOnly && !$fleet.isEnabled("claude") ? "skills" : parsed;
  });
  const meta = $derived(libraryTypeMeta(type));

  // Agent rules is its own screen; `?type=agent-rules` is only a way to name it.
  $effect(() => {
    if (requested === "agent-rules") void goto(resolve("library/agent-rules"), { replace: true });
  });
</script>

<PageShell
  title="Library"
  description={meta.description}
  width="wide"
>
  {#snippet subheader()}
    <LibraryTypeSwitch active={type} />
  {/snippet}
  {#key type}
    {#if type === "memories"}
      <MemoriesPanel />
    {:else if isDocType(type)}
      <LibraryList config={DOC_LISTS[type]} />
    {/if}
  {/key}
</PageShell>
