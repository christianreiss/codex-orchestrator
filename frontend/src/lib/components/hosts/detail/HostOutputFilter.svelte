<script lang="ts">
  /** Shorter command output on this host: what it does differently from the fleet, per engine it runs. */
  import { createQuery } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { RTK_ENGINES, type RtkPolicies } from "#lib/api/rtk.ts";
  import { ReadOnly, SettingsRow } from "#lib/components/page/index.ts";
  import RtkPolicyRow from "#lib/components/settings/RtkPolicyRow.svelte";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { id, engines }: { id: string; engines: readonly string[] } = $props();
  const query = createQuery(() => ({
    queryKey: ["hosts", id, "rtk"],
    queryFn: async () => {
      const value = await api.get<RtkPolicies>(`/admin/hosts/${id}/rtk`);
      if (!RTK_ENGINES.every((engine) => typeof value.engines?.[engine]?.enabled === "boolean")) throw new Error("Command output filtering policies are unavailable.");
      return value;
    },
  }));
  const canManage = $derived($authStore.can("hosts.manage"));
  const fleet = useFleetEngines();
  const shown = $derived(RTK_ENGINES.filter((engine) => $fleet.isEnabled(engine) && engines.includes(engine)));
  const value = $derived.by(() => {
    if (query.isPending) return "Loading…";
    if (!query.data) return "Not available";
    const own = shown.filter((engine) => query.data!.engines[engine].override !== null);
    return own.length === 0 ? "Fleet default" : own.length === 1 ? `${engineLabel(own[0]!)} ${query.data.engines[own[0]!].enabled ? "on" : "off"} here` : `${own.length} engines differ`;
  });
</script>

<SettingsRow id="host-rtk" testId="host-rtk" label="Command output filtering" description="Agents get shorter output from noisy commands." {value}
  error={query.error ? `Could not refresh output filtering: ${query.error.message}.` : null} onRetry={() => void query.refetch()} retryLabel="Retry output filtering">
  {#if query.data}
    {#if !canManage}<ReadOnly needs="hosts.manage" />{/if}
    <div class="-mx-4 -mb-4 divide-y border-t">
      {#each shown as engine (engine)}<RtkPolicyRow {engine} policy={query.data.engines[engine]} hostId={id} {canManage} stale={query.isError} />{/each}
    </div>
  {/if}
</SettingsRow>
