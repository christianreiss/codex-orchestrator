<script lang="ts" module>
  import { api } from "#lib/api/client.ts";
  import { HOUSEKEEPING_KEY, type HousekeepingPolicies } from "./housekeeping.ts";

  export const housekeepingRead = { queryKey: HOUSEKEEPING_KEY, queryFn: async () => {
    const result = await api.get<HousekeepingPolicies>("/admin/session-housekeeping");
    if (!result?.codex || !result.claude || !result.grok || !result.kimi) throw new Error("Session housekeeping rules are unavailable.");
    return result;
  } };
</script>

<script lang="ts">
  /**
   * When hosts delete old agent sessions: one row per engine with its rule in words, and the rule's
   * editor on demand. Overrides are edited on a host's own page; here they are only counted.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { hostOverridesQuery } from "#lib/api/settings.ts";
  import { SettingsGroup } from "#lib/components/page/index.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import HousekeepingRule from "./HousekeepingRule.svelte";

  const WAITS_FOR: Record<string, string> = {
    native_process_active: "the engine is always running there",
    active_native_runtime: "the engine is always running there",
    active_launch_or_maintenance: "a launch or another cleanup holds the lock",
    native_session_unidentified: "a running Claude process has no recognisable session",
    unsupported_native_database: "the engine keeps its data in a format cxx does not know yet",
    unsupported_native_index: "the engine keeps its data in a format cxx does not know yet",
    unsupported_or_locked_native_database: "the engine's database is locked or unknown",
    protection_unavailable: "the host could not ask the server which sessions to keep",
  };
  const query = createQuery(() => housekeepingRead);
  const overrides = hostOverridesQuery();
  // The response keeps all four rules; only engines switched on fleet-wide get a row.
  const fleet = useFleetEngines();
</script>

<SettingsGroup id="session-housekeeping" title="Agent sessions on the hosts" description="Deletes old transcripts. Sessions in use always stay."
  loading={query.isPending && "Loading session housekeeping rules"} rows={4}
  failed={query.isError && !query.data && { message: `Could not load session housekeeping rules: ${query.error.message}`, cause: query.error, onRetry: () => void query.refetch() }}
>
  {#if query.data}
    {#each $fleet.enabled as engine (engine)}
      <HousekeepingRule {engine} policy={query.data[engine]} overrides={overrides.data?.session_housekeeping?.[engine] ?? null} />
    {/each}
  {/if}
</SettingsGroup>

{#if query.data?.stalled?.length}
  <section aria-labelledby="stalled-title">
    <h2 id="stalled-title" class="text-h2">No clean-up for over a week</h2>
    <ul class="mt-1 divide-y" aria-label="Hosts without a completed cleanup">
      {#each query.data.stalled as row (`${row.host_id}:${row.engine}`)}
        <li class="py-2.5 text-body">
          <a class="font-mono text-body-sm font-medium outline-hidden hover:text-primary focus-visible:ring-2 focus-visible:ring-ring" href={resolve(`hosts/${row.host_id}#host-housekeeping`)}>{row.fqdn}</a> <span class="text-muted-foreground">{ENGINE_META[row.engine as Engine].label}</span>
          <p class="text-body-sm text-muted-foreground">Since {formatDateTime(row.skipped_since)}: {WAITS_FOR[row.reason ?? ""] ?? "the run failed"}. <code class="font-mono text-caption">cxx housekeeping status</code> there names the cause.</p>
        </li>
      {/each}
    </ul>
  </section>
{/if}
