<script lang="ts">
  /**
   * Everything that can be set, in one place: search on top, below it the pages and groups with how each one
   * stands. A value that is not there yet, failed or is not for this role leaves the row with its name alone.
   */
  import { resolve } from "$app/paths";
  import Search from "@lucide/svelte/icons/search";
  import { connectorConfig } from "#lib/api/connectors.ts";
  import { externalClientsQuery } from "#lib/api/externalClients.ts";
  import { apiSurfacesQuery, autoUpdateQuery, quotaModeQuery } from "#lib/api/settings.ts";
  import { createUsersQuery } from "#lib/api/users.ts";
  import type { Capability } from "#lib/auth/capabilities.ts";
  import { DEEP_NAV } from "#lib/components/command-palette/commands.ts";
  import { SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { SETTINGS_SECTIONS } from "#lib/nav.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { findSettings, settingHits } from "./settings-search.ts";
  import { settingsStatus } from "./settings-status.ts";

  const fleet = useFleetEngines();
  /** What this role may not read is not asked for. */
  const allowed = <T,>(needs: Capability, read: () => T): T | undefined => ($authStore.can(needs) ? read() : undefined);
  const limits = allowed("settings.read", quotaModeQuery);
  const updates = allowed("settings.read", autoUpdateQuery);
  const apis = allowed("settings.read", apiSurfacesQuery);
  const users = allowed("users.read", createUsersQuery);
  const connectors = allowed("account.self_manage", connectorConfig);
  const clients = allowed("external_clients.read", externalClientsQuery);
  const status = $derived<Record<string, string | undefined>>(settingsStatus({
    engines: $fleet, limits: limits?.data, updates: updates?.data, users: users?.data, apis: apis?.data, connectors: connectors?.data, clients: clients?.data,
    me: $authStore.user?.name ?? $authStore.user?.username,
  }));

  const hits = $derived(settingHits(SETTINGS_SECTIONS, DEEP_NAV, (engine) => $fleet.isEnabled(engine)));
  let query = $state("");
  const found = $derived(findSettings(hits, query));
</script>

<!-- As wide as the column below it. -->
<div class="relative max-w-xl xl:max-w-[calc(50%-0.75rem)]">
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
        {#each section.entries as entry (entry.id)}<SettingsRow icon={entry.icon} label={entry.label} description={entry.id in status ? undefined : entry.description} value={status[entry.id]} href={resolve(entry.href.slice(1))} />{/each}
      </SettingsGroup>
    {/each}
  </div>
{/if}
