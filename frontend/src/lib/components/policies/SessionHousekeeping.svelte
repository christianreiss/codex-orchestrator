<script lang="ts">
  import type { Engine } from "../../constants/engines";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { untrack } from "svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { api } from "#lib/api/client.ts";
  import { hostOverridesQuery } from "#lib/api/settings.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import PolicyRow from "./PolicyRow.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { hostEngines, hostsListQuery } from "#lib/api/hosts.ts";
  import { housekeepingNarrows } from "./shortening.ts";
  import { ENGINE_META } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  type Policy = { enabled: boolean; retention_days: number; max_bytes: number; min_age_days: number };
  type Effective = Policy & { source: "fleet" | "host"; override: Policy | null; fleet: Policy };
  type Stalled = { host_id: number; fqdn: string; engine: Engine; reason: string | null; skipped_since: string };
  type Policies = Record<Engine, Effective> & { stalled?: Stalled[] };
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
  /** The fleet-wide rule. Per-host overrides are edited on the host's page; here they are only counted. */
  const qc = useQueryClient();
  const endpoint = "/admin/session-housekeeping";
  const queryKey = ["settings", "session-housekeeping"];
  const query = createQuery<Policies>(() => ({ queryKey, queryFn: async () => {
    const result = await api.get<Policies>(endpoint);
    if (!result?.codex || !result.claude || !result.grok || !result.kimi) throw new Error("Session housekeeping rules are unavailable.");
    return result;
  } }));
  const overrides = hostOverridesQuery();
  // The response keeps all four rules; only engines switched on fleet-wide are offered.
  const fleet = useFleetEngines();
  let picked = $state<Engine>("codex");
  const engine = $derived<Engine>($fleet.isEnabled(picked) ? picked : ($fleet.enabled[0] ?? picked));
  let enabled = $state(true);
  let retention = $state(30);
  let budget = $state(5);
  let minimum = $state(7);
  let baseline = $state("");
  let adoptedEngine = $state<Engine | null>(null);
  const draft = $derived({ enabled, retention_days: retention, max_bytes: Math.round(budget * 1024 ** 3), min_age_days: minimum });
  const signature = (p: Effective) => JSON.stringify({ enabled: p.enabled, retention_days: p.retention_days, max_bytes: p.max_bytes, min_age_days: p.min_age_days });
  const draftSignature = $derived(JSON.stringify(draft));
  const dirty = $derived(baseline !== "" && draftSignature !== baseline);
  const conflict = $derived(dirty && !!query.data && signature(query.data[engine]) !== baseline);
  const valid = $derived(Number.isInteger(retention) && retention >= 1 && retention <= 3650 && Number.isInteger(minimum) && minimum >= 1 && minimum <= retention && Number.isFinite(budget) && budget >= 1 / 1024 && budget <= 1024);
  const canManage = $derived($authStore.can("settings.manage"));
  function adopt(p: Effective) {
    enabled = p.enabled; retention = p.retention_days; budget = p.max_bytes / 1024 ** 3; minimum = p.min_age_days; baseline = signature(p); adoptedEngine = engine;
  }
  $effect(() => {
    const p = query.data?.[engine];
    if (p) untrack(() => { if (adoptedEngine !== engine || !dirty) adopt(p); });
  });
  // Turning housekeeping on or shrinking a limit deletes transcripts on the hosts (D-5). The server
  // cannot count host-local sessions, so the question names the hosts that follow this rule instead.
  const hostList = hostsListQuery();
  const following = $derived.by(() => {
    if (!hostList.data) return null;
    const assigned = (hostList.data.hosts ?? []).filter((host) => hostEngines(host).includes(engine)).length;
    return Math.max(0, assigned - (overrides.data?.session_housekeeping?.[engine] ?? 0));
  });
  let askOpen = $state(false);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  function narrowingConsequence(hosts: number | null): string {
    const who = hosts === null ? "Every host that follows this rule deletes" : `${plural(hosts, "host follows", "hosts follow")} this rule; ${hosts === 1 ? "it deletes" : "each deletes"}`;
    return `${who} ${ENGINE_META[engine].label} transcripts older than ${plural(retention, "day", "days")}, or beyond ${budget} GiB once they are ${plural(minimum, "day", "days")} old, at its next cleanup. Deleted transcripts cannot be restored. Hosts do not report how many sessions that is.`;
  }
  function submit(): void {
    if (!canManage || conflict || !valid) return;
    const saved = query.data?.[engine];
    if (saved && housekeepingNarrows(saved, draft)) { save.reset(); askOpen = true; return; }
    save.mutate(draft);
  }
  const save = createMutation(() => ({ mutationFn: (value: Policy) => api.post<Effective>(`${endpoint}/${engine}`, value),
    // The saved rule is the new baseline at once: an edit typed before the refetch lands stays a
    // draft instead of being overwritten by it (the refetch adopts only while nothing is edited).
    onSuccess: (saved, value) => {
      const stored = saved ?? { ...value, source: "fleet", override: null, fleet: value };
      qc.setQueryData<Policies>(queryKey, (old) => (old ? { ...old, [engine]: { ...old[engine], ...stored } } : old));
      baseline = signature(stored as Effective);
      void qc.invalidateQueries({ queryKey });
    },
    onSettled: () => { void qc.invalidateQueries({ queryKey }); },
  }));
</script>
<DraftGuard {dirty} preserveOnSamePath />
<PolicyRow
  id="session-housekeeping"
  stacked
  label="Clean up old agent sessions"
  help="Keep recent conversations and remove older sessions to reclaim disk space, per engine and local user."
  details="Deletion permanently removes transcripts and their session history. Active sessions, pins, open goals, queued work and fleet resume or wake bindings stay protected. An agent's last session stays while it has pending work or a wake, or was active within the retention period. Protected or young sessions may exceed the budget. Claude is cleaned beside running sessions; the other engines are cleaned once none of their processes runs, at most daily."
  overrideCount={overrides.data?.session_housekeeping?.[engine] ?? null}
  overrideNoun={`${ENGINE_META[engine].label} rule`}
>
  <div class="flex flex-wrap items-center gap-3">
    <label for="housekeeping-engine-fleet" class="text-body-sm font-medium">Engine</label>
    <SimpleSelect id="housekeeping-engine-fleet" aria-label="Engine" value={engine} onValueChange={(value) => (picked = value as Engine)} disabled={save.isPending || dirty} aria-describedby="housekeeping-engine-hint" options={$fleet.enabled.map((option) => ({ value: option, label: ENGINE_META[option].label }))} />
    <span id="housekeeping-engine-hint" class="text-caption text-muted-foreground empty:hidden">{dirty ? "Save or reload this rule before switching engine." : ""}</span>
  </div>
  {#if query.isPending}<StateBlock state="loading" rows={3} message="Loading session housekeeping rules" />
  {:else if query.error}
    <StateBlock state="error" cause={query.error} message={`Could not load session housekeeping rules: ${query.error.message}`} onRetry={() => void query.refetch()} />
  {:else}
    <form class="space-y-4" onsubmit={(event) => { event.preventDefault(); submit(); }}>
      <p class="text-caption text-muted-foreground">The switch and the fields below are one rule: they are saved together with Save rule.</p>
      <fieldset disabled={!canManage || save.isPending} class="space-y-3 disabled:opacity-60">
        <label class="flex items-center gap-2 text-body"><Switch checked={enabled} onCheckedChange={(value) => enabled = value} disabled={!canManage || save.isPending} aria-label="Enable automatic housekeeping"/>Enable automatic housekeeping</label>
        <div class="grid gap-3 sm:grid-cols-3">
          <label class="grid gap-1 text-body">Retention (days)<Input class="max-w-xs h-9" type="number" min="1" max="3650" step="1" bind:value={retention} required/></label>
          <label class="grid gap-1 text-body">Budget (GiB)<Input class="max-w-xs h-9" type="number" min="0.0009765625" max="1024" step="any" bind:value={budget} required/></label>
          <label class="grid gap-1 text-body">Minimum age under pressure (days)<Input class="max-w-xs h-9" type="number" min="1" max={retention} step="1" bind:value={minimum} required/></label>
        </div>
      </fieldset>
      {#if !valid}<p role="alert" class="text-body text-destructive">Enter valid durations and a budget. Minimum age must not exceed retention.</p>{/if}
      {#if conflict}<p role="alert" class="text-body text-destructive">The saved rule changed. Reload it before saving.</p>{/if}
      {#if !canManage}<p class="text-body-sm text-muted-foreground">Read only: changes require <code class="font-mono">settings.manage</code>.</p>{/if}
      <div class="flex gap-2">
        <Button type="submit" size="sm" disabled={!canManage || !dirty || !valid || conflict || save.isPending}>Save rule</Button>
        <Button type="button" variant="outline" size="sm" onclick={() => { if (query.data) adopt(query.data[engine]); }} disabled={save.isPending}>Reload saved rule</Button>
      </div>
      {#if save.error}<p role="alert" class="text-body text-destructive">Save failed: {save.error.message}</p>{/if}
      {#if save.isSuccess}<p role="status" class="text-body text-muted-foreground">Rule saved.</p>{/if}
    </form>
    {#if query.data.stalled?.length}
      <div class="space-y-1">
        <h4 class="text-body-sm font-medium">No completed cleanup for over a week</h4>
        <ul class="divide-y rounded-md border text-body-sm" aria-label="Hosts without a completed cleanup">
          {#each query.data.stalled as row (`${row.host_id}:${row.engine}`)}
            <li class="px-3 py-2">
              <a class="font-medium underline-offset-4 hover:underline focus-visible:underline" href={resolve(`hosts/${row.host_id}?tab=operations`)}>{row.fqdn}</a>, {ENGINE_META[row.engine].label}
              <span class="block text-muted-foreground">Since {formatDateTime(row.skipped_since)}: {WAITS_FOR[row.reason ?? ""] ?? "the run failed"}. <code class="font-mono">cxx housekeeping status</code> on the host names the cause.</span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}
  {/if}
</PolicyRow>

<ConfirmDialog
  bind:open={askOpen}
  title={`Delete more ${ENGINE_META[engine].label} sessions?`}
  description={narrowingConsequence(following)}
  confirmLabel="Save rule"
  busyLabel="Saving…"
  destructive
  busy={save.isPending}
  error={save.isError ? `Save failed: ${save.error.message}` : null}
  onConfirm={async () => {
    // The rule changed while the question was open: close it; the card names the conflict.
    if (conflict) { askOpen = false; return; }
    await save.mutateAsync(draft);
    askOpen = false;
  }}
/>
