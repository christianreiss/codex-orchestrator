<script lang="ts">
  import { formatDateTime } from "#lib/utils/format.ts";
  import { LiveSteps, notSaved, rowReport, SettingsGroup, SettingsRow, type LiveStep } from "#lib/components/page/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import HostAgentLevels from "#lib/components/hosts/HostAgentLevels.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import {
    wrapperRolloutActionMutation,
    wrapperRolloutEnabledMutation,
    wrapperRolloutQuery,
    type RolloutAction,
    type RolloutStatus,
    type WrapperRollout,
  } from "#lib/api/wrapper-rollout.ts";

  const query = wrapperRolloutQuery();
  const action = wrapperRolloutActionMutation();
  const toggle = wrapperRolloutEnabledMutation();

  const canManage = $derived($authStore.can("hosts.manage"));
  const rollout = $derived(query.data?.rollout ?? null);
  const live = $derived(rollout?.status === "active" || rollout?.status === "halted");
  const canaries = $derived((query.data?.hosts ?? []).filter((h) => h.canary && !h.excluded).length);
  const eligible = $derived((query.data?.hosts ?? []).filter((h) => !h.excluded).length);
  const busy = $derived(action.isPending || toggle.isPending);

  const STATUS_WORD: Record<RolloutStatus, string> = { active: "is on its way", halted: "is halted", complete: "is released to every host", cancelled: "was cancelled" };
  /** The server names a stage "canary" or by its share of the other hosts ("10%"). */
  const stageWord = (stage: string) => stage === "canary" ? "the first hosts" : stage === "100%" ? "all hosts" : `${stage} of the rest`;
  /** The stages as live steps: the current one names how many of its hosts run the new version and when it ends. */
  const steps = $derived.by<LiveStep[]>(() => (query.data?.settings.stages ?? []).map((stage, index) => {
    const label = stageWord(stage).replace(/^the /, "").replace(/^./, (first) => first.toUpperCase());
    if (!rollout || index > rollout.stage_index) return { id: stage, label, state: "pending" };
    if (index < rollout.stage_index) return { id: stage, label, state: "done" };
    // Only the hosts this stage added count: the next one waits for one of them, not for an earlier host.
    const own = rollout.stage_host_ids ?? rollout.admitted_host_ids;
    const confirmed = `${rollout.confirmed_host_ids.filter((id) => own.includes(id)).length} of ${own.length} on the new version`;
    return rollout.status === "active"
      ? { id: stage, label, state: "active", detail: rollout.soak_ends_at ? `${confirmed} · ${rollout.next_stage ? "next stage" : "can finish"} from ${time(rollout.soak_ends_at)}` : confirmed }
      : { id: stage, label, state: "skipped", detail: `Halted · ${confirmed}` };
  }));

  type Question = { title: string; body: string; confirm: string; done: string };
  /** What each action does, said before it is done, in the words of the page (INT-4: the button names the action). */
  function questionFor(kind: RolloutAction, { target_version: version, next_stage, status }: WrapperRollout): Question {
    const next = next_stage ? stageWord(next_stage) : null;
    switch (kind) {
      case "halt": return {
        title: "Halt this rollout?",
        body: `No further stage starts until you resume. Hosts that were already offered ${version} keep it or can still install it.`,
        confirm: "Halt rollout",
        done: "Rollout halted.",
      };
      case "resume": return {
        title: "Resume this rollout?",
        body: `The waiting time of this stage starts again. ${next ? "The next stage follows" : "The rollout ends"} when it is over and one of this stage's hosts runs ${version}.`,
        confirm: "Resume rollout",
        done: "Rollout resumed.",
      };
      case "promote": return next ? {
        title: `Go on to ${next} now?`,
        body: `The waiting time of this stage is skipped, even if none of its hosts runs ${version} yet. The next hosts are offered it at once.${status === "halted" ? " This also ends the halt." : ""}`,
        confirm: `Go on to ${next}`,
        done: "The next stage has started.",
      } : {
        title: "Finish this rollout now?",
        body: `The last stage already reaches every host that updates itself. Only its waiting time is skipped, even if none of its hosts runs ${version} yet.`,
        confirm: "Finish rollout",
        done: "Rollout finished.",
      };
      case "complete": return {
        title: "Release to every host now?",
        body: `The remaining stages are skipped: every host is offered ${version} at once. This cannot be undone here, and hosts refuse a lower version number. To go back, publish the earlier version again under a higher number.`,
        confirm: "Release to all hosts",
        done: "Released to every host.",
      };
    }
  }

  let confirmingOff = $state(false);
  let pending = $state<RolloutAction | null>(null);
  let confirming = $state(false);
  // The rollout can reach its next stage while the question is open, so the words follow it until they are confirmed.
  let submitted = $state<Question | null>(null);
  const question = $derived(submitted ?? (pending && rollout ? questionFor(pending, rollout) : null));
  let actionError = $state<string | null>(null);
  let actionDone = $state<string | null>(null);

  function ask(kind: RolloutAction) {
    actionError = null;
    actionDone = null;
    submitted = null;
    pending = kind;
    confirming = true;
  }

  async function run() {
    // One answer per question: a second click while the dialog fades out would go on by another stage.
    if (!pending || !question || submitted) return;
    submitted = question;
    try {
      await action.mutateAsync({ action: pending });
      actionDone = submitted.done;
      confirming = false;
    } catch (error) {
      submitted = null;
      actionError = (error as Error).message;
    }
  }

  function setEnabled(enabled: boolean) {
    if (enabled || !live) return toggle.mutate(enabled);
    toggle.reset();
    confirmingOff = true;
  }

  function time(value: string): string {
    return formatDateTime(value);
  }
</script>

<SettingsGroup id="cxx-rollout" title="New host-agent versions"
  loading={query.isPending && "Loading the rollout"} rows={2}
  failed={query.isError && !query.data && { message: "Could not load the rollout.", cause: query.error, onRetry: () => void query.refetch() }}
>
  {#if query.data}
    <SettingsRow
      id="wrapper-rollout" label="Staged releases" labelFor="wrapper-rollout-toggle" descriptionId="wrapper-rollout-help"
      description={query.data.enabled ? `Hosts that try new versions first: ${canaries} of ${eligible}. Each stage waits ${query.data.settings.soak_minutes} minutes.` : "Off: every host is offered the newest release at once."}
      {...rowReport(toggle, null, confirmingOff)}
    >
      {#snippet info()}
        <p>A stage needs one of its own hosts on the new version, and its waiting time over, before the next one starts. A busy host updates once its agents are idle and never holds a stage up.</p>
        <p>Choose the hosts that try new versions first on their own page: Try new host-agent versions early.</p>
        {#if query.data?.enabled_source === "env"}<p class="text-muted-foreground">This is the server's default; the first change here is stored and then counts.</p>{/if}
      {/snippet}
      {#snippet note()}{#if !canManage}<p class="text-body-sm text-muted-foreground">Changes need <code class="font-mono text-caption">hosts.manage</code>.</p>{/if}{/snippet}
      {#snippet control()}
        <Switch
          id="wrapper-rollout-toggle"
          bind:checked={() => query.data?.enabled ?? false, () => {}}
          disabled={!canManage || busy}
          aria-describedby="wrapper-rollout-help"
          onCheckedChange={setEnabled}
        />
      {/snippet}
    </SettingsRow>
    {#if rollout}
      <div class="space-y-3 px-4 py-4" data-testid="rollout-progress">
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h3 class="text-body font-medium"><span class="font-mono text-body-sm">{rollout.from_version} → {rollout.target_version}</span> <span class="text-muted-foreground">{STATUS_WORD[rollout.status]}</span></h3>
          {#if live}
            <div class="flex flex-wrap gap-2">
              <!-- One button for both, so the keyboard stays on it when a halt turns it into Resume. -->
              <Button size="sm" variant={rollout.status === "active" ? "outline" : "default"} disabled={!canManage || busy} onclick={() => ask(rollout.status === "active" ? "halt" : "resume")}>{rollout.status === "active" ? "Halt" : "Resume"}</Button>
              <Button size="sm" variant="outline" disabled={!canManage || busy} onclick={() => ask("promote")}>{rollout.next_stage ? "Next stage now" : "Finish now"}</Button>
              <!-- In the last stage "Finish now" already does this. -->
              {#if rollout.next_stage}<Button size="sm" variant="ghost" disabled={!canManage || busy} onclick={() => ask("complete")}>Release to all now</Button>{/if}
            </div>
          {/if}
        </div>
        {#if live}
          <LiveSteps {steps} label="Rollout stages" />
          {#if rollout.halted_reason}<p class="text-body-sm">{rollout.halted_reason}</p>{/if}
        {/if}
        <div role="status" aria-live="polite" class="empty:hidden">{#if actionDone}<p class="text-body-sm text-muted-foreground">{actionDone}</p>{/if}</div>
      </div>
    {/if}
  {/if}
  <HostAgentLevels />
</SettingsGroup>

<ConfirmDialog
  bind:open={confirmingOff}
  title="Stop staging new releases?"
  description="A rollout is in progress. With staging off, every host is offered the newest version at once; the remaining stages and their waiting times no longer apply."
  confirmLabel="Turn staging off"
  destructive
  busy={toggle.isPending}
  error={toggle.error ? notSaved(toggle.error) : null}
  onConfirm={() => toggle.mutate(false, { onSuccess: () => { confirmingOff = false; } })}
/>

{#if question}
  <ConfirmDialog
    bind:open={confirming}
    title={question.title}
    description={question.body}
    confirmLabel={question.confirm}
    busyLabel="Working…"
    destructive={pending === "complete"}
    busy={action.isPending}
    error={actionError}
    onConfirm={run}
    onClose={() => { pending = null; submitted = null; }}
  />
{/if}
