<script lang="ts">
  /**
   * `/settings` is the index of everything that can be set; `?group=` is one group of fleet settings.
   * Beside a group stands the settings menu, so the index itself shows none.
   */
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { PageShell, ReadOnly, StateBlock } from "#lib/components/page/index.ts";
  import { sharedDenial } from "#lib/api/access-denied.ts";
  import { apiStateQuery } from "#lib/api/settings.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { SETTINGS_GROUPS, SETTINGS_GROUP_TITLE, isSettingsGroup, settingsGroupForHash, type SettingsGroup } from "#lib/components/settings/settings-anchors.ts";
  import SettingsIndex from "#lib/components/settings/SettingsIndex.svelte";
  import HostsTab from "#lib/components/settings/tabs/HostsTab.svelte";
  import AgentsTab from "#lib/components/settings/tabs/AgentsTab.svelte";
  import TerminalTab from "#lib/components/settings/tabs/TerminalTab.svelte";
  import RolloutTab from "#lib/components/settings/tabs/RolloutTab.svelte";
  import RetentionTab from "#lib/components/settings/tabs/RetentionTab.svelte";
  import { followHash } from "#lib/utils/follow-hash.svelte.ts";

  const canManage = $derived($authStore.can("settings.manage"));
  // Every group reads with the same permission: without it the page says so once, not each row for itself (INT-7).
  const traffic = apiStateQuery();
  const refusal = $derived($authStore.can("settings.read") ? sharedDenial([traffic]) : { capability: "settings.read" });
  const requested = $derived(page.url.searchParams.get("group"));
  const current = $derived<SettingsGroup | null>(isSettingsGroup(requested) ? requested : null);
  const VIEW = { hosts: HostsTab, agents: AgentsTab, terminal: TerminalTab, rollout: RolloutTab, retention: RetentionTab };

  // A group mounts on first visit and then stays, behind the index too, so a draft in one survives a look elsewhere in Settings.
  let visited = $state<Set<SettingsGroup>>(new Set());
  $effect(() => { if (current && !visited.has(current)) visited = new Set([...visited, current]); });

  // An old bookmark names a row only (`/settings#retention`): the group that holds it opens.
  followHash(async (hash) => {
    const group = settingsGroupForHash(hash);
    if (group && group !== current) await goto(`?group=${group}${hash}`, { replace: true, reset: false });
  });
</script>

<PageShell title={current ? SETTINGS_GROUP_TITLE[current] : "Settings"} width={current ? "narrow" : "default"}>
  {#if !current}<SettingsIndex />
  {:else if refusal}<StateBlock state="denied" capability={refusal.capability} />
  {:else if !canManage}<ReadOnly needs="settings.manage" />{/if}
  {#if !refusal}
    {#each SETTINGS_GROUPS as group (group)}
      {@const View = VIEW[group]}
      <div class="space-y-8" hidden={group !== current}>{#if visited.has(group) || group === current}<View />{/if}</div>
    {/each}
  {/if}
</PageShell>
