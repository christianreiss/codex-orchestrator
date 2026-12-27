<script lang="ts">
  /**
   * The engine's own row: whether it is on in the fleet, on how many hosts, and its switch. Both
   * directions ask first. Off suspends the engine everywhere; nothing is uninstalled and no sign-in is
   * deleted, and the console itself needs no engine, so all of them may be off at once.
   */
  import { toast } from "svelte-sonner";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { authStore } from "#lib/stores/auth.ts";
  import { apiSurfacesQuery, engineStateMutation, engineStateQuery, engineStateQueryKey } from "#lib/api/settings.ts";
  import { hostEngines, hostsListQuery } from "#lib/api/hosts.ts";
  import type { EngineStateRow, EngineStateValue } from "#lib/api/types.ts";
  import { rowReport, SettingsRow, Timestamp } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { fleetEngineView } from "#lib/engines/fleet-state.ts";
  import ConsequenceList from "./ConsequenceList.svelte";
  import { engineSwitchConfirmCopy } from "./engine-switch-consequences";

  let { engine }: { engine: Engine } = $props();

  const qc = useQueryClient();
  const query = engineStateQuery();
  // Both unconditional: a capability read once at mount would freeze them if the session resolves
  // late. A viewer without access gets one swallowed 403 and the question drops the count.
  const hosts = hostsListQuery();
  const surfaces = apiSurfacesQuery();

  const view = $derived(fleetEngineView<EngineStateRow>(query.data));
  const row = $derived(view.row(engine));
  const on = $derived(view.isEnabled(engine));
  const meta = $derived(ENGINE_META[engine]);
  const label = $derived(row?.label ?? meta.label);

  /** The position the open question is about; the switch itself shows what is stored. */
  let pending = $state<boolean | null>(null);
  /** What the dialog shows; kept after `pending` clears, so it does not re-word itself while it closes. */
  let shown = $state(true);

  const mutation = engineStateMutation({
    onSuccess: (data) => {
      // The confirmed row at once, so the switch moves with the answer and not with the read that follows.
      const { previous: _previous, hosts_suspended: _suspended, ...saved } = data;
      qc.setQueryData<EngineStateValue>(engineStateQueryKey, (prev) =>
        prev?.engines ? { engines: prev.engines.map((r: EngineStateRow) => (r.engine === saved.engine ? { ...r, ...saved } : r)) } : prev,
      );
      pending = null;
      const suspended = data.hosts_suspended > 0 ? `; ${data.hosts_suspended} ${data.hosts_suspended === 1 ? "host" : "hosts"} suspended` : "";
      toast.success(data.enabled
        ? `${label} is on; hosts resume it at their next start or within 15 minutes`
        : `${label} is off${suspended}. New starts are refused.`);
    },
    onError: () => { pending = null; },
  });

  const copy = $derived(engineSwitchConfirmCopy(shown, {
    label,
    command: meta.command,
    activeHosts: hosts.data?.hosts?.filter((host) => host.status === "active" && hostEngines(host).includes(engine)).length ?? null,
    routedApis: surfaces.data?.surfaces?.filter((s) => s.backend === engine && !s.disabled).map((s) => s.base_path) ?? null,
    lastEnabled: !shown && view.known && view.enabled.length === 1 && view.enabled[0] === engine,
  }));

  const status = $derived.by(() => {
    if (!row) return query.isPending ? "Loading…" : "Not available";
    const count = `${row.assigned_hosts} ${row.assigned_hosts === 1 ? "host" : "hosts"}`;
    return row.enabled ? `On · ${count}` : `Off · ${count} suspended`;
  });

  function request(enabled: boolean) { shown = enabled; pending = enabled; }
</script>

{#snippet toggle()}
  <Switch id="engine-switch-{engine}" bind:checked={() => on, () => {}} disabled={!$authStore.can("settings.manage") || mutation.isPending}
    onCheckedChange={request} aria-label="{label} ({meta.command})" aria-describedby="engine-switch-{engine}-state" />
{/snippet}
<!-- No switch before the server has said how it stands: `on` is a guess until then. -->
<SettingsRow
  {label} description={status} descriptionId="engine-switch-{engine}-state" labelFor={row ? `engine-switch-${engine}` : undefined} control={row ? toggle : undefined}
  {...rowReport(mutation, query)}
>
  {#snippet info()}
    <p>Off: no host starts <code class="font-mono text-caption">{meta.command}</code> and the server stops renewing and checking its accounts.</p>
    <p>Running sessions go on. Nothing is uninstalled or deleted.</p>
    {#if row?.updated_at}<p class="text-muted-foreground">Changed <Timestamp value={row.updated_at} absolute />{row.updated_by ? ` by ${row.updated_by}` : ""}.</p>{/if}
  {/snippet}
  {#snippet note()}
    {#if row && !on}<p class="text-body-sm text-muted-foreground">The settings below apply once it is on again.</p>{/if}
  {/snippet}
</SettingsRow>

<ConfirmDialog
  open={pending !== null && pending !== on}
  size="lg"
  title={copy.title}
  description={copy.description}
  confirmLabel={copy.confirmLabel}
  busyLabel="Applying…"
  destructive={copy.destructive}
  busy={mutation.isPending}
  onConfirm={() => { if (pending !== null) mutation.mutate({ engine, enabled: pending }); }}
  onClose={() => (pending = null)}
>
  <ConsequenceList items={copy.consequences} warning={copy.warning} />
</ConfirmDialog>
