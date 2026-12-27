<script lang="ts">
  /**
   * What an operator does with a run: its group and the More menu in the header, a reason for every
   * change, and the sheet that puts another agent in charge. A lost answer repeats the same request.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { resolve } from "$app/paths";
  import { goto } from "$app/navigation";
  import CircleSlash from "@lucide/svelte/icons/circle-slash";
  import ClipboardList from "@lucide/svelte/icons/clipboard-list";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import Link from "@lucide/svelte/icons/link";
  import MessagesSquare from "@lucide/svelte/icons/messages-square";
  import OctagonPause from "@lucide/svelte/icons/octagon-pause";
  import Pause from "@lucide/svelte/icons/pause";
  import Play from "@lucide/svelte/icons/play";
  import UserCog from "@lucide/svelte/icons/user-cog";
  import Workflow from "@lucide/svelte/icons/workflow";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { workflowsApi, workflowRunKeys, type WorkflowRun } from "#lib/api/workflows.ts";
  import { IconAction, MoreOptions } from "#lib/components/page/index.ts";
  import AgentSelect from "#lib/components/schedules/AgentSelect.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { controlErrorText } from "./helpers.ts";
  import { reportText } from "./report-text.ts";
  import { runActions, type RunAction } from "./run-words.ts";

  type Props = { run: WorkflowRun; issues: unknown[]; allowed?: boolean; /** The change being asked about. */ asked?: RunAction | null; assigning?: boolean };
  let { run, issues, allowed = false, asked = $bindable(null), assigning = $bindable(false) }: Props = $props();

  const can = $derived(runActions(run));
  const canPickAgent = $derived($authStore.can("agent_messaging.read"));
  const workflow = $derived(resolve(`workflows/definitions/${encodeURIComponent(run.workflow_slug ?? run.workflow_id)}?version=${run.workflow_version}`));
  const group = $derived(run.communication && $authStore.can("agent_messaging.reveal_content") ? resolve(`agents?view=live&room=${encodeURIComponent(run.communication.room_id)}`) : null);
  // After a recovery the agent already is the coordinator: it continues, it does not acquire.
  const handover = $derived(`The operator assigned you as coordinator of workflow run ${run.run_id}. Read the workflows Skill and this run, check its current state, then continue where it stands: claim tasks before work, record evidence, then finish and evaluate. Report: ${run.report_url}`);

  const ASK: Record<RunAction, { title: string; description: string; confirm: string; keep?: string; destructive?: boolean }> = {
    pause: { title: "Pause new work?", description: "Nobody takes another task. A process already running goes on.", confirm: "Pause new work" },
    block: { title: "Record a blocker?", description: "The run waits until somebody resumes it. A process already running goes on.", confirm: "Record blocker" },
    resume: { title: "Resume this run?", description: "Agents can take its tasks again.", confirm: "Resume run" },
    prepare_cancel: { title: "Cancel this prepared run?", description: "It never starts, so nothing is evaluated.", confirm: "Cancel run", keep: "Keep it", destructive: true },
    request_cancel: { title: "Cancel this run?", description: "Nobody takes another task. A process already running goes on until somebody has checked it.", confirm: "Request cancellation", keep: "Keep it running", destructive: true },
  };

  let menu = $state(false);
  let reason = $state("");
  let recoveryReason = $state("");
  let target = $state("");
  let recovered = $state("");
  const addresses = agentMessagingAddressesQuery(() => canPickAgent && allowed && assigning);
  const agents = $derived((addresses.data?.addresses ?? []).filter((agent) => agent.enabled && agent.eligible));
  const targetId = $derived(target.trim().replace(/^agent:/, ""));
  const targetName = $derived.by(() => { const agent = agents.find((entry) => entry.id === targetId); return agent ? agent.name || agent.alias || agent.username : `agent:${targetId}`; });

  const client = useQueryClient();
  let request: { fingerprint: string; id: string } | null = null;
  const control = createMutation(() => ({
    mutationFn: (action: RunAction | "coordinator_recover") => {
      const why = action === "coordinator_recover" ? recoveryReason : reason;
      const fingerprint = JSON.stringify({ action, why, targetId, version: run.version });
      if (request?.fingerprint !== fingerprint) request = { fingerprint, id: crypto.randomUUID() };
      const input = { client_request_id: request.id, expected_run_version: run.version, reason: why };
      return action === "prepare_cancel" ? workflowsApi.cancelPrepared(run.run_id, input) : workflowsApi.control(run.run_id, { ...input, action, ...(action === "coordinator_recover" ? { target_address_id: targetId } : {}) });
    },
    onSuccess: async (_result, action) => {
      request = null;
      if (action === "coordinator_recover") { recovered = targetName; recoveryReason = ""; target = ""; }
      else { asked = null; reason = ""; }
      await client.invalidateQueries({ queryKey: workflowRunKeys.all });
    },
  }));
  const failure = $derived(control.error instanceof ApiError ? controlErrorText(control.error.code, control.error.message) : control.error ? "The change could not be applied." : null);
  const stale = $derived(control.error instanceof ApiError && control.error.code === "workflow_run_version_conflict");

  function ask(action: RunAction) { control.reset(); asked = action; }
  function assign() { control.reset(); recovered = ""; incomplete = false; assigning = true; }
  /** The assignment was sent with something missing. */
  let incomplete = $state(false);
  function sendAssignment(event: SubmitEvent) {
    event.preventDefault();
    if (control.isPending) return;
    if (recoveryReason.trim() && targetId) return control.mutate("coordinator_recover");
    incomplete = true;
    void focusInvalid(event.currentTarget as HTMLFormElement);
  }
  /** Opens the menu for a link to the controls (`#run-controls`). */
  export function showMenu() { menu = true; }
  async function copy(text: string, what: string) {
    try { await navigator.clipboard.writeText(text); toast.success(`${what} copied`); }
    catch { toast.error("Copy failed", { description: "The browser did not allow it." }); }
  }
</script>

{#snippet reload()}
  {#if stale}<div class="space-y-1"><Button variant="outline" size="sm" onclick={async () => { await client.invalidateQueries({ queryKey: workflowRunKeys.all }); control.reset(); }}>Reload the run</Button><p class="text-body-sm text-muted-foreground">Your reason stays here.</p></div>{/if}
{/snippet}

{#if group}<IconAction label={run.status === "completed" ? "Read the group's history" : "Open the run's group"} href={group}><MessagesSquare aria-hidden="true" /></IconAction>{/if}
<IconAction label="Copy link" onclick={() => void copy(run.report_url, "Link")}><Link aria-hidden="true" /></IconAction>
<DropdownMenu.Root bind:open={menu}>
  <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props} variant="ghost" size="icon" class="text-muted-foreground hover:text-foreground pointer-coarse:h-11 pointer-coarse:w-11" aria-label="More run actions" title="More"><Ellipsis class="h-4 w-4" aria-hidden="true" /></Button>{/snippet}</DropdownMenu.Trigger>
  <DropdownMenu.Content align="end" class="w-60">
    <DropdownMenu.Item onSelect={() => void copy(reportText(run, issues), "Report")}><ClipboardList />Copy report</DropdownMenu.Item>
    <DropdownMenu.Item onSelect={() => void goto(workflow)}><Workflow />Open the workflow</DropdownMenu.Item>
    {#if allowed && run.status !== "completed"}
      <DropdownMenu.Separator />
      {#if can.resume}<DropdownMenu.Item onSelect={() => ask("resume")}><Play />Resume run…</DropdownMenu.Item>{/if}
      {#if can.pause}<DropdownMenu.Item onSelect={() => ask("pause")}><Pause />Pause new work…</DropdownMenu.Item>{/if}
      {#if can.block}<DropdownMenu.Item onSelect={() => ask("block")}><OctagonPause />Record blocker…</DropdownMenu.Item>{/if}
      <DropdownMenu.Item onSelect={assign}><UserCog />Assign coordinator…</DropdownMenu.Item>
      {#if can.prepare_cancel || can.request_cancel}
        <DropdownMenu.Separator />
        <DropdownMenu.Item class="text-destructive [&>svg:first-child]:text-destructive" disabled={!can.prepare_cancel && run.cancel_requested} onSelect={() => ask(can.prepare_cancel ? "prepare_cancel" : "request_cancel")}><CircleSlash />{can.prepare_cancel ? "Cancel prepared run…" : run.cancel_requested ? "Cancellation requested" : "Cancel run…"}</DropdownMenu.Item>
      {/if}
    {/if}
  </DropdownMenu.Content>
</DropdownMenu.Root>

<ConfirmDialog
  open={asked !== null}
  title={asked ? ASK[asked].title : ""}
  description={asked ? ASK[asked].description : ""}
  confirmLabel={asked ? ASK[asked].confirm : ""}
  cancelLabel={(asked && ASK[asked].keep) || "Cancel"}
  destructive={!!asked && !!ASK[asked].destructive}
  busy={control.isPending}
  confirmDisabled={!reason.trim()}
  error={assigning ? null : failure}
  onConfirm={() => { if (asked) control.mutate(asked); }}
  onClose={() => (asked = null)}
>
  <FormField id="run-control-reason" label="Reason" required><Textarea id="run-control-reason" rows={2} class="min-h-16" bind:value={reason} /></FormField>
  {@render reload()}
</ConfirmDialog>

<Sheet.Root bind:open={assigning}>
  <Sheet.Content class="flex w-full flex-col sm:max-w-md">
    <Sheet.Header><Sheet.Title>Assign coordinator</Sheet.Title><Sheet.Description>It starts no process and opens no access.</Sheet.Description></Sheet.Header>
    {#if recovered}
      <p role="status">Recovery assigned to {recovered}.</p>
      <Sheet.Footer><Button variant="outline" onclick={() => (assigning = false)}>Done</Button><CopyButton value={handover} label="Copy the assignment for that agent" toastMessage="Assignment copied" variant="default" /></Sheet.Footer>
    {:else}
      <form id="run-recovery-form" class="flex flex-1 flex-col gap-5 pb-5" novalidate onsubmit={sendAssignment}>
        {#if canPickAgent}
          <FormField id="run-recovery-agent" label="Agent" required error={incomplete && !targetId ? "Choose an agent." : undefined}>{#snippet children({ describedBy, invalid })}<AgentSelect id="run-recovery-agent" label="Agent" by="id" bind:value={target} {agents} {describedBy} {invalid} />{/snippet}</FormField>
          {#if addresses.isError}<p role="alert" class="text-body-sm text-destructive">Could not load the agents: {addresses.error.message}</p>{/if}
        {:else}
          <FormField id="run-recovery-agent" label="Agent address" hint="Picking from a list needs agent_messaging.read." required error={incomplete && !targetId ? "Enter the agent's address." : undefined}>{#snippet children(field)}<Input id="run-recovery-agent" class="font-mono" bind:value={target} placeholder="agent:…" aria-describedby={field.describedBy} aria-invalid={field.invalid} />{/snippet}</FormField>
        {/if}
        <FormField id="run-recovery-reason" label="Reason" required error={incomplete && !recoveryReason.trim() ? "Say why; the run keeps it." : undefined}>{#snippet children({ describedBy, invalid })}<Textarea id="run-recovery-reason" rows={2} class="min-h-16" bind:value={recoveryReason} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}</FormField>
        {#if canPickAgent}<MoreOptions label="Paste an address instead"><FormField id="run-recovery-paste" label="Agent address"><Input id="run-recovery-paste" class="font-mono" bind:value={target} placeholder="agent:…" /></FormField></MoreOptions>{/if}
        {#if failure}<p role="alert" class="text-body-sm text-destructive">{failure}</p>{/if}
        {@render reload()}
      </form>
      <Sheet.Footer>
        <Button variant="outline" onclick={() => (assigning = false)}>Cancel</Button>
        <Button type="submit" form="run-recovery-form" disabled={control.isPending}>{control.isPending ? "Assigning…" : "Assign coordinator"}</Button>
      </Sheet.Footer>
    {/if}
  </Sheet.Content>
</Sheet.Root>
