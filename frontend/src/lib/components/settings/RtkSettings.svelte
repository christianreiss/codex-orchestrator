<script lang="ts">
  /** Shorter command output, fleet-wide: one switch per engine. A host's own choice is on its page (`HostOutputFilter`). */
  import { createQuery } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { RTK_ENGINES, type RtkPolicies } from "#lib/api/rtk.ts";
  import { hostOverridesQuery } from "#lib/api/settings.ts";
  import { SettingsGroup, StateBlock } from "#lib/components/page/index.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import RtkPolicyRow from "./RtkPolicyRow.svelte";

  const query = createQuery(() => ({
    queryKey: ["settings", "rtk"],
    queryFn: async () => {
      const value = await api.get<RtkPolicies>("/admin/rtk");
      if (!RTK_ENGINES.every((engine) => typeof value.engines?.[engine]?.enabled === "boolean")) throw new Error("Command output filtering policies are unavailable.");
      return value;
    },
  }));
  const overrides = hostOverridesQuery();
  const canManage = $derived($authStore.can("settings.manage"));
  // The response keeps all four policies; only engines switched on fleet-wide get a row.
  const fleet = useFleetEngines();
  const shown = $derived(RTK_ENGINES.filter((engine) => $fleet.isEnabled(engine)));
</script>
<SettingsGroup
  id="rtk" title="Command output filtering" description="Agents get shorter output from noisy commands. Applies to new sessions."
  loading={query.isPending && "Loading output filtering policies"} rows={4}
  failed={query.isError && !query.data && { message: `Could not load output filtering: ${query.error.message}`, cause: query.error, onRetry: () => void query.refetch(), retryLabel: "Retry output filtering" }}
>
  {#snippet info()}
    <p>RTK condenses the output of supported commands; the agent decides when to use it.</p>
    <p>The full output stays on the host until the session ends and is never collected here.</p>
    <p><code class="font-mono text-caption">--no-rtk</code> starts a session without it, <code class="font-mono text-caption">rtk bypass &lt;command&gt;</code> runs one command unfiltered.</p>
  {/snippet}
  {#if query.error}<div class="px-4 py-3"><StateBlock state="stale" cause={query.error} message={`Could not refresh output filtering: ${query.error.message}.`} description="These values may be old; changes are paused." onRetry={() => void query.refetch()} retryLabel="Retry output filtering" /></div>{/if}
  {#if query.data}
    {#each shown as engine (engine)}<RtkPolicyRow {engine} policy={query.data.engines[engine]} {canManage} stale={query.isError} overrideCount={overrides.data?.rtk?.[engine] ?? null} />{/each}
  {/if}
</SettingsGroup>
