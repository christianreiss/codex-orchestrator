<script lang="ts">
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { workflowsApi, workflowRunKeys, type WorkflowRun } from "#lib/api/workflows.ts";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { Section, SaveState } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { controlErrorText } from "./helpers.ts";
  let { run, allowed = false, assignment = "", onCopy }: { run: WorkflowRun; allowed?: boolean; assignment?: string; onCopy?: (text: string, label: string) => void } = $props();
  let reason = $state(""), recoveryReason = $state(""), target = $state(""), recovered = $state(""), pending = $state<{ fingerprint: string; id: string } | null>(null), saved = $state(false);
  const client = useQueryClient();
  const canPickAgent = $derived($authStore.can("agent_messaging.read"));
  const addresses = agentMessagingAddressesQuery(() => canPickAgent && allowed);
  const agentOptions = $derived([{ value: "", label: "Choose an agent" }, ...(addresses.data?.addresses ?? []).filter(a => a.enabled && a.eligible).map(a => ({ value: a.id, label: `${a.name || a.alias || a.username} · ${engineLabel(a.engine)}${a.fqdn ? ` · ${a.fqdn}` : ""}` }))]);
  const targetId = $derived(target.trim().replace(/^agent:/, ""));
  // Which controls apply to this status; the server refuses the others. Resume sits in Open work, beside the reason the run waits.
  const canPause = $derived(run.status === "running"), canBlock = $derived(["running", "paused"].includes(run.status));
  const canCancelPrepared = $derived(run.status === "pending" && (!run.coordinator || !!run.preparation)), canRequestCancel = $derived(!canCancelPrepared && ["running", "paused", "blocked"].includes(run.status));
  const hasControls = $derived(canPause || canBlock || canCancelPrepared || canRequestCancel);
  const control = createMutation(() => ({ mutationFn: (action: string) => {
    const why = action === "coordinator_recover" ? recoveryReason : reason;
    const fingerprint = JSON.stringify({ action, why, targetId, version: run.version });
    if (pending?.fingerprint !== fingerprint) pending = { fingerprint, id: crypto.randomUUID() };
    const input = { client_request_id: pending!.id, expected_run_version: run.version, reason: why };
    return action === "prepare_cancel" ? workflowsApi.cancelPrepared(run.run_id, input) : workflowsApi.control(run.run_id, { ...input, action, ...(action === "coordinator_recover" ? { target_address_id: targetId } : {}) });
  }, onSuccess: async (_result, action) => {
    pending = null; saved = true;
    if (action === "coordinator_recover") { recovered = agentOptions.find(o => o.value === targetId)?.label ?? `agent:${targetId}`; recoveryReason = ""; target = ""; } else reason = "";
    await client.invalidateQueries({ queryKey: workflowRunKeys.all });
  } }));
  const failure = $derived(control.error instanceof ApiError ? controlErrorText(control.error.code, control.error.message) : control.error ? "The control could not be applied." : "");
  const stale = $derived(control.error instanceof ApiError && control.error.code === "workflow_run_version_conflict");
</script>
{#if allowed && run.status !== "completed"}
  <Section id="run-controls" title="Run controls" description={canPause || canRequestCancel ? "Pause and cancellation stop new claims. They do not stop an external process already running." : undefined}><div class="max-w-3xl space-y-3">
    {#if hasControls}
      <FormField id="run-control-reason" label="Reason for control" required><Textarea id="run-control-reason" rows={2} bind:value={reason} /></FormField>
      <div class="flex flex-wrap gap-2">{#if canPause}<Button variant="outline" disabled={!reason.trim() || control.isPending} onclick={() => control.mutate("pause")}>Pause new work</Button>{/if}{#if canBlock}<Button variant="outline" disabled={!reason.trim() || control.isPending} onclick={() => control.mutate("block")}>Record blocker</Button>{/if}{#if canCancelPrepared}<Button variant="outline" disabled={!reason.trim() || control.isPending} onclick={() => control.mutate("prepare_cancel")}>Cancel prepared run</Button>{:else if canRequestCancel}<Button variant="outline" disabled={!reason.trim() || control.isPending || run.cancel_requested} onclick={() => control.mutate("request_cancel")}>Request cancellation</Button>{/if}</div>
    {:else}<p class="text-body-sm text-muted-foreground">No pause or cancellation applies while a run is {run.status}. Only a new coordinator can be assigned.</p>{/if}
    <details id="run-recovery" class="scroll-mt-20 text-body-sm" open={!hasControls || run.attention === "coordinator_not_connected"}><summary class="cursor-pointer py-2">Assign a coordinator for recovery</summary>
      <p class="mb-2 text-muted-foreground">Assignment creates no process and grants no access to external systems.</p>
      <div class="space-y-3">
        {#if canPickAgent}<FormField id="run-recovery-agent" label="Agent"><SimpleSelect id="run-recovery-agent" class="w-full" bind:value={target} options={agentOptions} /></FormField>
          <details class="text-muted-foreground"><summary class="cursor-pointer py-1">Paste an agent address instead</summary><FormField id="run-recovery-paste" label="Agent address"><Input id="run-recovery-paste" bind:value={target} placeholder="agent:…" /></FormField></details>
        {:else}<FormField id="run-recovery-agent" label="Agent address" hint="Listing agents needs agent_messaging.read. Paste the address an agent gave you."><Input id="run-recovery-agent" bind:value={target} placeholder="agent:…" /></FormField>{/if}
        <FormField id="run-recovery-reason" label="Reason for the recovery" required><Textarea id="run-recovery-reason" rows={2} bind:value={recoveryReason} /></FormField>
        <Button variant="outline" disabled={!recoveryReason.trim() || !targetId || control.isPending} onclick={() => control.mutate("coordinator_recover")}>Assign recovery coordinator</Button>
      </div>
    </details>
    {#if recovered}<div role="status" class="flex flex-wrap items-center gap-2 text-body-sm"><span>Recovery assigned to {recovered}.</span>{#if assignment && onCopy}<Button variant="outline" size="sm" onclick={() => onCopy(assignment, "Assignment")}>Copy the assignment for that agent</Button>{/if}</div>{/if}
    {#if control.isPending || (saved && !control.error)}<SaveState pending={control.isPending} {saved} />{/if}
    {#if failure}<p role="alert" class="text-body-sm text-destructive">{failure}</p>{/if}
    {#if stale}<Button variant="outline" onclick={() => client.invalidateQueries({ queryKey: workflowRunKeys.all })}>Reload current run state</Button><p class="text-body-sm">Review the refreshed run before repeating the control. Your reason is retained.</p>{/if}
  </div></Section>
{/if}
