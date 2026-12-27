<script lang="ts">
  /** When old agent sessions are deleted on this host: the fleet's rule, or an own one per engine. */
  import { createQuery } from "@tanstack/svelte-query";
  import { api } from "#lib/api/client.ts";
  import { ReadOnly, SettingsRow } from "#lib/components/page/index.ts";
  import { isEngine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import HostCleanupRule from "./HostCleanupRule.svelte";
  import { housekeepingSummary, type HostHousekeeping } from "./housekeeping";

  let { id, engines }: { id: string; engines: readonly string[] } = $props();
  const query = createQuery<HostHousekeeping>(() => ({
    queryKey: ["hosts", id, "housekeeping"],
    queryFn: async () => {
      const value = await api.get<HostHousekeeping>(`/admin/hosts/${id}/session-housekeeping`);
      const rules = Object.entries(value?.policies ?? {});
      if (rules.length === 0 || !rules.every(([engine, rule]) => isEngine(engine) && typeof rule?.enabled === "boolean")) throw new Error("Session cleanup rules are unavailable.");
      return value;
    },
  }));
  const canManage = $derived($authStore.can("hosts.manage"));
  // A host shows only what it runs, and only engines switched on fleet-wide.
  const fleet = useFleetEngines();
  const shown = $derived($fleet.enabled.filter((engine) => engines.includes(engine)));
</script>

<SettingsRow id="host-housekeeping" testId="host-housekeeping" label="Session cleanup" description="Old agent sessions are deleted to free disk space."
  value={query.isPending ? "Loading…" : !query.data ? "Not available" : housekeepingSummary(query.data, shown)}
  error={query.error ? `Could not refresh session cleanup: ${query.error.message}.` : null} onRetry={() => void query.refetch()} retryLabel="Retry session cleanup">
  {#snippet info()}<p>Sessions that run or have work waiting are never deleted. A change applies with the host's next cleanup.</p>{/snippet}
  {#if query.data}
    {#if !canManage}<ReadOnly needs="hosts.manage" />{/if}
    <div class="-mx-4 -mb-4 divide-y border-t">
      {#each shown as engine (engine)}<HostCleanupRule {id} {engine} policy={query.data.policies[engine]} report={query.data.last_runs?.[engine]} disabled={!canManage || query.isError} />{/each}
    </div>
  {/if}
</SettingsRow>
