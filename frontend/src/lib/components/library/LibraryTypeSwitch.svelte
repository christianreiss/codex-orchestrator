<script lang="ts">
  /** The Library's kinds as the page's one tab row, shared by the lists and the agent rules. */
  import { resolve } from "$app/paths";
  import TabNav from "#lib/components/layout/TabNav.svelte";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { libraryListHref, offeredLibraryTypes, type LibraryTypeId } from "./library-types";

  let { active }: { active: LibraryTypeId } = $props();
  const fleet = useFleetEngines();
  const items = $derived(
    offeredLibraryTypes($fleet.isEnabled("claude")).map((type) => ({ href: resolve(libraryListHref(type.id).slice(1)), label: type.label, icon: type.icon, active: type.id === active })),
  );
</script>

<TabNav {items} aria-label="Library content type" />
