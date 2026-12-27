<script lang="ts">
  /** The engines of this host. Turning one on is one click; turning one off ends its work here at once, so it asks. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { rowReport, SettingsGroup, SettingsRow, type RowReport } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate, isConfirmCancelled } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { createClaudeVersionMutation, createCodexVersionMutation, createGrokVersionMutation, createHostEnginesMutation, createKimiVersionMutation, createModelOverrideMutation, hostEngines } from "#lib/api/hosts.ts";
  import type { HostDetail, HostDetailResponse, HostEngine } from "#lib/api/types.ts";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { hostEngineInfo } from "../hostEngineInfo";
  import { runQuiet } from "./actions";
  import HostEngineRow from "./HostEngineRow.svelte";
  import { keptOverrides, overrideKindLabel, type HostOverride } from "./hostOverrides";

  let { host, id, overview }: { host: HostDetail; id: string; overview?: HostDetailResponse["overview"] } = $props();

  const qc = useQueryClient();
  const fleet = useFleetEngines();
  const mutation = createHostEnginesMutation(qc);
  const model = createModelOverrideMutation(qc);
  const versions = { codex: createCodexVersionMutation(qc), claude: createClaudeVersionMutation(qc), grok: createGrokVersionMutation(qc), kimi: createKimiVersionMutation(qc) };
  const canChange = $derived($authStore.can("hosts.security_transition"));
  const canManage = $derived($authStore.can("hosts.manage"));

  // Only engines switched on fleet-wide get a row. One that is off stays in `assigned`, so changing
  // another keeps it; the last switched-on engine cannot go, or the host could run nothing.
  const assigned = $derived(hostEngines(host) as HostEngine[]);
  const active = $derived(assigned.filter((engine) => $fleet.isEnabled(engine)));
  const info = $derived(hostEngineInfo(host, $fleet.disabled));
  const kept = $derived(keptOverrides(host, active));
  const next = (engine: HostEngine, on: boolean): HostEngine[] => {
    const current: HostEngine[] = assigned.length ? [...assigned] : ["codex"];
    return on ? Array.from(new Set([...current, engine])) : current.filter((item) => item !== engine);
  };

  /** The switch used last: its row says how that went. */
  let asked = $state<{ engine: HostEngine; on: boolean } | null>(null);
  const report = (engine: HostEngine): Partial<RowReport> => (asked?.engine === engine ? { ...rowReport(mutation, null, removal.open), onRetry: () => asked && toggle(engine, asked.on) } : {});

  const removal = new ConfirmGate<HostEngine>();
  const removed = $derived(removal.value ? engineLabel(removal.value) : "");
  function toggle(engine: HostEngine, on: boolean): void {
    if (next(engine, on).length === 0) return;
    asked = { engine, on };
    if (on) return mutation.mutate({ id, engines: next(engine, true) });
    mutation.reset();
    removal.ask(engine).catch((err) => { if (!isConfirmCancelled(err)) throw err; });
  }
  const clear = (o: HostOverride) => runQuiet(o.kind === "version"
    ? versions[o.engine].mutateAsync({ id, version: null })
    : model.mutateAsync({ id, engine: o.engine as Engine, ...(o.kind === "model" ? { model: null } : { reasoning_effort: null }) })).catch(() => {});
</script>

<div class="space-y-2">
  <SettingsGroup title="Engines" id="host-engines">
    {#each $fleet.enabled as engine (engine)}
      <HostEngineRow {host} {id} {engine} {overview} {canManage} assigned={assigned.includes(engine)}
        locked={!canChange || mutation.isPending || (assigned.includes(engine) && active.length <= 1)} report={report(engine)} onToggle={(on) => toggle(engine, on)} />
    {/each}
    <!-- A value kept for an engine that is not active here stays visible until somebody clears it. -->
    {#each kept as o (`${o.engine}-${o.kind}`)}
      <SettingsRow testId="kept-override" engine={o.engine} label="{engineLabel(o.engine)} {overrideKindLabel(o.kind)}" description="{o.value}, kept for when {engineLabel(o.engine)} runs here again">
        {#snippet control()}<Button variant="outline" size="sm" aria-label="Clear {engineLabel(o.engine)} {overrideKindLabel(o.kind)}" disabled={!canManage || model.isPending} onclick={() => void clear(o)}>Clear</Button>{/snippet}
      </SettingsRow>
    {/each}
  </SettingsGroup>
  {#if info.length}
    <ul class="space-y-0.5 px-4 text-body-sm text-muted-foreground" aria-label="Engine and version details">
      {#each info as note (note.id)}<li>{note.text}</li>{/each}
    </ul>
  {/if}
</div>

<ConfirmDialog
  bind:open={removal.open}
  title="Turn off {removed} on {host.fqdn}?"
  description="Queued messages, open conversations and conferences of {removed} agents on this host end now, and install commands made before this stop working."
  confirmLabel="Turn off {removed}"
  busyLabel="Turning off…"
  destructive
  busy={removal.busy}
  error={removal.error}
  onConfirm={() => removal.confirm((engine) => mutation.mutateAsync({ id, engines: next(engine, false) }), `Could not turn off ${removed}`)}
  onClose={() => removal.cancel()}
/>
