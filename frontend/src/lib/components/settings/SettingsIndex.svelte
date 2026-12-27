<script lang="ts">
  /** Everything that can be set, in one place: search on top, the pages and groups below it with a line each. */
  import { resolve } from "$app/paths";
  import Search from "@lucide/svelte/icons/search";
  import { DEEP_NAV } from "#lib/components/command-palette/commands.ts";
  import { SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { SETTINGS_SECTIONS } from "#lib/nav.ts";
  import { findSettings, settingHits } from "./settings-search.ts";

  const fleet = useFleetEngines();
  const hits = $derived(settingHits(SETTINGS_SECTIONS, DEEP_NAV, (engine) => $fleet.isEnabled(engine)));
  let query = $state("");
  const found = $derived(findSettings(hits, query));
</script>

<div class="relative max-w-xl">
  <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
  <Input type="search" bind:value={query} class="pl-9" placeholder="Find a setting" aria-label="Find a setting" />
</div>

{#if query.trim()}
  <p class="sr-only" role="status">{found.length} {found.length === 1 ? "setting" : "settings"} found</p>
  {#if found.length}
    <SettingsGroup title="Results" hideTitle>
      {#each found as hit (hit.href)}<SettingsRow label={hit.label} description={hit.description} value={hit.place} href={resolve(hit.href.slice(1))} />{/each}
    </SettingsGroup>
  {:else}
    <StateBlock state="no-match" message="Nothing matches “{query.trim()}”" description="Try another word." onClearFilters={() => (query = "")} />
  {/if}
{:else}
  <div class="grid gap-x-6 gap-y-7 xl:grid-cols-2 xl:items-start">
    {#each SETTINGS_SECTIONS as section (section.id)}
      <SettingsGroup title={section.label}>
        {#each section.entries as entry (entry.id)}<SettingsRow icon={entry.icon} label={entry.label} description={entry.description} href={resolve(entry.href.slice(1))} />{/each}
      </SettingsGroup>
    {/each}
  </div>
{/if}
