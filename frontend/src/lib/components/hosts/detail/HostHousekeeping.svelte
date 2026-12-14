<script lang="ts">
  /**
   * Per-host session cleanup rules (HOSTS-17, D-23): what the host actually follows, per engine it
   * runs, inherited from the fleet rule or overridden here. Collapsed like the output-filtering
   * block next to it: inheriting the fleet default is the normal case, so the summary says so.
   */
  import { untrack } from "svelte";
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { api } from "#lib/api/client.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { engineLabel, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { Section } from "#lib/components/page/index.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { housekeepingSummary, describeRule, describeRun, type HostHousekeeping, type HousekeepingRule } from "./housekeeping";

  let { hostId, engines }: { hostId: string; engines: readonly string[] } = $props();
  const id = untrack(() => hostId);

  const qc = useQueryClient();
  const queryKey = ["hosts", id, "housekeeping"];
  const query = createQuery<HostHousekeeping>(() => ({
    queryKey,
    queryFn: async () => {
      const value = await api.get<HostHousekeeping>(`/admin/hosts/${id}/session-housekeeping`);
      const rules = Object.entries(value?.policies ?? {});
      if (rules.length === 0 || !rules.every(([engine, rule]) => isEngine(engine) && typeof rule?.enabled === "boolean")) throw new Error("Session cleanup rules are unavailable.");
      return value;
    },
  }));
  const canManage = $derived($authStore.can("hosts.manage"));
  const fleet = useFleetEngines();
  // A host shows only what it runs, and only engines switched on fleet-wide.
  const shown = $derived($fleet.enabled.filter((engine) => engines.includes(engine)));
  const summary = $derived(query.isPending ? "Loading…" : !query.data ? "Unavailable" : housekeepingSummary(query.data, shown));

  let editing = $state<Engine | null>(null);
  let enabled = $state(true);
  let retention = $state(30);
  let budget = $state(5);
  let minimum = $state(7);
  let attempted = $state<string | null>(null);
  const valid = $derived(
    Number.isInteger(retention) && retention >= 1 && retention <= 3650 &&
    Number.isInteger(minimum) && minimum >= 1 && minimum <= retention &&
    Number.isFinite(budget) && budget >= 1 / 1024 && budget <= 1024,
  );

  const save = createMutation(() => ({
    mutationFn: (v: { engine: Engine; body: HousekeepingRule | { inherit: true } }) => api.post(`/admin/hosts/${id}/session-housekeeping/${v.engine}`, v.body),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey }), qc.invalidateQueries({ queryKey: ["settings", "host-overrides"] })]),
  }));

  function edit(engine: Engine): void {
    const p = query.data!.policies[engine];
    enabled = p.enabled; retention = p.retention_days; budget = p.max_bytes / 1024 ** 3; minimum = p.min_age_days;
    save.reset();
    editing = engine;
  }
  async function submit(engine: Engine): Promise<void> {
    attempted = engine;
    try {
      await save.mutateAsync({ engine, body: { enabled, retention_days: retention, max_bytes: Math.round(budget * 1024 ** 3), min_age_days: minimum } });
      editing = null;
    } catch { /* inline error below */ }
  }
  async function inherit(engine: Engine): Promise<void> {
    attempted = engine;
    try { await save.mutateAsync({ engine, body: { inherit: true } }); editing = null; } catch { /* inline error below */ }
  }
</script>

<details class="group border-t pt-3" data-testid="host-housekeeping">
  <summary class="flex cursor-pointer list-none flex-wrap items-center gap-2 text-h2 [&::-webkit-details-marker]:hidden">
    <ChevronRight class="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden="true" />
    Session cleanup
    <span class="text-body-sm font-normal text-muted-foreground">{summary}</span>
  </summary>
  <div class="mt-4">
    <Section id="host-housekeeping" title="Session cleanup" description="Old agent sessions are removed on this host to reclaim disk space. Each engine follows the fleet rule unless it has its own. Active sessions and sessions with pending work stay protected. Changes apply at the host's next cleanup run.">
      {#if !canManage}<p class="text-body-sm text-muted-foreground">Read only. Changing these rules requires hosts.manage.</p>{/if}
      {#if query.isPending}<StateBlock state="loading" rows={3} message="Loading session cleanup rules" />{/if}
      {#if query.error}<StateBlock state={query.data ? "stale" : "error"} cause={query.error} message={`Could not refresh session cleanup: ${query.error.message}.`} onRetry={() => void query.refetch()} retryLabel="Reload session cleanup" />{/if}
      {#if query.data}
        <div class="divide-y border-y">
          {#each shown as engine (engine)}
            {@const policy = query.data.policies[engine]}
            {@const run = describeRun(query.data.last_runs?.[engine])}
            <div class="space-y-2 py-3" data-testid={`housekeeping-${engine}`}>
              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="min-w-0">
                  <h3 class="text-body font-semibold">{engineLabel(engine)}</h3>
                  <p class="text-body-sm text-muted-foreground">{describeRule(policy)} · {policy.source === "host" ? "Host override" : "Fleet default"}</p>
                </div>
                {#if editing !== engine}
                  <div class="flex gap-2">
                    <Button variant="outline" size="sm" disabled={!canManage || save.isPending || query.isError} onclick={() => edit(engine)} aria-label={`${policy.source === "host" ? "Edit" : "Override"} ${engineLabel(engine)} cleanup rule`}>{policy.source === "host" ? "Edit rule" : "Override…"}</Button>
                    {#if policy.source === "host"}
                      <Button variant="outline" size="sm" disabled={!canManage || save.isPending || query.isError} onclick={() => void inherit(engine)} aria-label={`${engineLabel(engine)} inherit fleet cleanup rule`}>Inherit</Button>
                    {/if}
                  </div>
                {/if}
              </div>
              {#if run}
                <p class="text-body-sm text-muted-foreground">{run.text}{#if run.at} · <Timestamp value={run.at} />{/if}</p>
              {/if}
              {#if editing === engine}
                <form class="space-y-3" onsubmit={(event) => { event.preventDefault(); if (valid) void submit(engine); }}>
                  <label class="flex items-center gap-2 text-body"><Switch checked={enabled} onCheckedChange={(v) => (enabled = v)} aria-label={`${engineLabel(engine)} enable automatic cleanup`} />Enable automatic cleanup</label>
                  <div class="grid gap-3 sm:grid-cols-3">
                    <label class="grid gap-1 text-body">Retention (days)<Input class="h-9 max-w-xs" type="number" min="1" max="3650" step="1" bind:value={retention} required /></label>
                    <label class="grid gap-1 text-body">Budget (GiB)<Input class="h-9 max-w-xs" type="number" min="0.0009765625" max="1024" step="any" bind:value={budget} required /></label>
                    <label class="grid gap-1 text-body">Minimum age under pressure (days)<Input class="h-9 max-w-xs" type="number" min="1" max={retention} step="1" bind:value={minimum} required /></label>
                  </div>
                  {#if !valid}<p role="alert" class="text-body-sm text-destructive">Enter valid durations and a budget. Minimum age must not exceed retention.</p>{/if}
                  <div class="flex gap-2">
                    <Button type="submit" size="sm" disabled={!valid || save.isPending}>{save.isPending ? "Saving…" : "Save rule"}</Button>
                    <Button type="button" variant="ghost" size="sm" disabled={save.isPending} onclick={() => (editing = null)}>Cancel</Button>
                  </div>
                </form>
              {/if}
              {#if save.error && attempted === engine}<p role="alert" class="text-body-sm text-destructive">Save failed: {save.error.message}</p>{/if}
            </div>
          {/each}
        </div>
      {/if}
      <p class="mt-3 text-body-sm text-muted-foreground">The fleet rule is set in Settings under Retention.</p>
    </Section>
  </div>
</details>
