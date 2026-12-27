<script lang="ts">
  /** One run (pattern "Detail"): how it stands, what came out, its work as live steps, what is handed over and what was learned. */
  import { createInfiniteQuery, createQuery } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import Check from "@lucide/svelte/icons/check";
  import CircleHelp from "@lucide/svelte/icons/circle-help";
  import X from "@lucide/svelte/icons/x";
  import { workflowRunKeys, workflowsApi, type WorkflowDefinition } from "#lib/api/workflows.ts";
  import { MoreOptions, Notice, PageShell, Section, StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import OpenRow from "#lib/components/workflows/OpenRow.svelte";
  import RunControls from "#lib/components/workflows/RunControls.svelte";
  import RunEvaluation from "#lib/components/workflows/RunEvaluation.svelte";
  import RunFacts from "#lib/components/workflows/RunFacts.svelte";
  import RunHistory from "#lib/components/workflows/RunHistory.svelte";
  import RunPreparation from "#lib/components/workflows/RunPreparation.svelte";
  import RunSummary from "#lib/components/workflows/RunSummary.svelte";
  import RunTasks from "#lib/components/workflows/RunTasks.svelte";
  import StepsBar from "#lib/components/workflows/StepsBar.svelte";
  import TaskSequence from "#lib/components/workflows/TaskSequence.svelte";
  import ValueFacts from "#lib/components/workflows/ValueFacts.svelte";
  import WorkflowAvailability from "#lib/components/workflows/WorkflowAvailability.svelte";
  import WorkflowMarkdown from "#lib/components/workflows/WorkflowMarkdown.svelte";
  import WorkflowRunForm from "#lib/components/workflows/WorkflowRunForm.svelte";
  import WorkflowValue from "#lib/components/workflows/WorkflowValue.svelte";
  import { canceledBeforeExecution, memberOf, recheckAt, statusLabel } from "#lib/components/workflows/helpers.ts";
  import { RUN_TONE, runState } from "#lib/components/workflows/run-state.ts";
  import { isTaskIssue, taskWord, type RunAction } from "#lib/components/workflows/run-words.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { setPageLabel } from "#lib/stores/page-label.ts";
  import { followHash } from "#lib/utils/follow-hash.svelte.ts";
  import { relativeTime } from "#lib/utils/format.ts";

  const canRead = $derived($authStore.can("workflows.read"));
  const id = $derived(page.params.id ?? "");
  const report = createQuery(() => ({ queryKey: workflowRunKeys.report(id), queryFn: () => workflowsApi.report(id), enabled: canRead }));
  // A detached coordinator counts as gone after the reconnect grace, and no event says so (D-20): look once then.
  $effect(() => recheckAt([report.data?.attention_due_at], () => report.refetch()));
  const run = $derived(canRead ? report.data : undefined);
  const allowed = $derived($authStore.can("workflows.run") && !report.isError);
  $effect(() => { if (run?.title) return setPageLabel(page.url.pathname, run.title); });

  const taskPages = createInfiniteQuery(() => ({
    queryKey: workflowRunKeys.tasks(id),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => workflowsApi.runGet(id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { next_cursor?: string | number | null }) => (last.next_cursor == null ? undefined : String(last.next_cursor)),
    enabled: canRead && !!run,
  }));
  const tasks = $derived(taskPages.data?.pages.flatMap((part) => part.tasks) ?? run?.tasks ?? []);
  const counts = $derived(run?.task_counts);
  const total = $derived(counts?.total ?? run?.document?.tasks.length ?? tasks.length);
  const succeeded = $derived(counts ? (counts.by_status.succeeded ?? 0) : tasks.filter((task) => task.status === "succeeded").length);
  const troubled = $derived(tasks.filter(isTaskIssue));
  // Counted over the whole run by the server, against those on the pages loaded so far.
  const unloaded = $derived(counts ? Math.max(0, ["uncertain", "blocked", "failed"].reduce((sum, status) => sum + (counts.by_status[status] ?? 0), 0) - troubled.length) : 0);
  const issues = $derived([...(run?.open_items ?? []), ...troubled.map((task) => `${task.title}: ${statusLabel(task.status)}.`)]);

  const now = $derived(run ? runState(run) : null);
  // A notice on top names what the run waits for; the line under the title then only says that it needs you.
  const noticed = $derived(now?.group === "waiting" && !run?.preparation?.phase.match(/clarifying|awaiting_confirmation/));
  const ended = $derived(!!run && ["evaluating", "completed"].includes(run.status));
  const neverRan = $derived(!!run && canceledBeforeExecution(run));
  const preparing = $derived(run?.status === "pending" && !!run.preparation && !!run.document);
  const halted = $derived(!!run && ["paused", "blocked"].includes(run.status));
  const halt = $derived(halted ? (run?.last_control ?? null) : null);
  const haltedBy = $derived(halt ? (halt.actor.name ?? (halt.actor.kind === "admin" ? "an operator" : "an agent")) : null);
  const facts = $derived((run?.results ?? run?.report?.results ?? {}) as Record<string, unknown>);
  const criteria = $derived(neverRan ? [] : [...(run?.criteria ?? [])].sort((a, b) => Number(a.status === "met") - Number(b.status === "met")));
  const met = $derived(criteria.filter((criterion) => criterion.status === "met").length);
  const assignment = $derived(run ? `Continue workflow run ${run.run_id}. Read the workflows Skill and this run, acquire coordination if eligible, clarify questions and obtain explicit confirmation of the current summary before starting, claim tasks before work, record evidence, then finish and evaluate. Report: ${run.report_url}` : "");

  let asked = $state<RunAction | null>(null);
  let assigning = $state(false);
  let historyOpen = $state(false);
  let controls = $state<RunControls>();
  let wanted = $state("");
  $effect(() => {
    if (!run || !allowed || !wanted) return;
    if (wanted === "#run-recovery") assigning = run.status !== "completed";
    else controls?.showMenu();
    wanted = "";
  });
  followHash(async (hash) => {
    if (hash === "#history") historyOpen = true;
    if (hash !== "#run-recovery" && hash !== "#run-controls") return;
    wanted = hash;
    return false;
  });
</script>

{#snippet standing()}
  {#if run && now}
    <div class="fact-line min-w-0">
      <span class="inline-flex items-baseline gap-2">{#if now.dot}<StatusDot state={now.dot} class="translate-y-[-1px]" />{/if}<span class={now.tone === "plain" ? "font-medium text-foreground" : RUN_TONE[now.tone]} data-testid="run-state">{noticed ? "Needs you" : now.text}</span></span>
      {#if ended && !neverRan}<span class="tabular-nums">{succeeded} of {total} tasks</span>{/if}
      <span>{#if run.finished_at}<Timestamp value={run.finished_at} live />{:else}last change <Timestamp value={run.updated_at} live />{/if}</span>
    </div>
  {/if}
{/snippet}
{#snippet criterionMark(status: string)}
  {#if status === "met"}<Check class="mt-[0.1875rem] h-4 w-4 shrink-0 text-primary" aria-hidden="true" /><span class="sr-only">Met:</span>
  {:else if status === "not_met"}<X class="mt-[0.1875rem] h-4 w-4 shrink-0 text-destructive" aria-hidden="true" /><span class="sr-only">Not met:</span>
  {:else}<CircleHelp class="mt-[0.1875rem] h-4 w-4 shrink-0 text-warning" aria-hidden="true" /><span class="sr-only">{statusLabel(status)}:</span>{/if}
{/snippet}

<PageShell title={run?.title ?? "Run"} status={run ? standing : undefined} inlineActions>
  {#snippet actions()}{#if run}<RunControls bind:this={controls} {run} {issues} {allowed} bind:asked bind:assigning />{/if}{/snippet}

  {#if !canRead}<StateBlock state="denied" message="Workflows are not available to this account" capability="workflows.read" />
  {:else if report.isPending}<StateBlock state="loading" message="Loading the run" rows={6} />
  {:else if report.isError}<StateBlock state={run ? "stale" : "error"} cause={report.error} message={run ? "Could not refresh this run." : "Could not load this run."} onRetry={() => report.refetch()} />{/if}

  {#if run}
    {#if run.attention === "coordinator_not_connected" && run.coordinator}
      <!-- D-20: nobody can continue or evaluate the run until a coordinator is connected; first on the page. -->
      <Notice tone="warning" title="Coordinator not connected" description={`Nobody continues or evaluates this run until ${memberOf(run, run.coordinator.address_id).name} is back or another agent takes over.`} testId="coordinator-lost">
        {#snippet action()}{#if allowed}<Button size="sm" variant="outline" onclick={() => (assigning = true)}>Assign coordinator</Button>{/if}{/snippet}
      </Notice>
    {/if}
    {#if halted}
      <Notice id="halted" tone={now?.group === "waiting" ? "warning" : "neutral"} title={halt ? `${halt.action === "block" ? "Blocked" : "Paused"} by ${haltedBy} ${relativeTime(halt.at)}` : run.status === "blocked" ? "Blocked" : "Paused"} description={halt?.reason ?? "No reason was recorded."} testId="run-halted">
        {#snippet action()}{#if allowed}<Button size="sm" variant="outline" onclick={() => (asked = "resume")}>Resume run…</Button>{/if}{/snippet}
      </Notice>
    {/if}
    {#if run.cancel_requested && run.status !== "completed"}<Notice title="Cancellation requested" description="What still runs outside has to be checked before the run can end." />{/if}
    {#if run.status === "pending" && !run.coordinator}
      <Notice tone={now?.text === "Needs an agent" ? "warning" : "neutral"} title={now?.text === "Needs an agent" ? "Needs an agent" : "No agent is on it yet"} description="Give an agent this assignment. Nothing starts by itself.">
        <MoreOptions label="Show the text" class="mt-1"><pre class="whitespace-pre-wrap text-body-sm [overflow-wrap:anywhere]">{assignment}</pre></MoreOptions>
        {#snippet action()}<CopyButton value={assignment} label="Copy assignment" size="sm" toastMessage="Assignment copied" />{/snippet}
      </Notice>
    {/if}
    {#if !run.enabled}<Notice title="Workflows are switched off" description="This run can still record results and be evaluated." />{/if}
    {#if run.status !== "completed"}<WorkflowAvailability />{/if}

    <div class="@container pt-2">
      <div class="grid grid-cols-1 gap-x-12 gap-y-8 @4xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div class="min-w-0 space-y-9">
          {#if preparing || (neverRan && run.preparation)}
            <Section title="Preparation" hideTitle><RunPreparation {run} {allowed} /></Section>
          {:else if run.status === "pending" && run.document}
            <Section title="Answers"><WorkflowRunForm definition={{ document: run.document, workflow_id: run.workflow_id, version: run.workflow_version } as WorkflowDefinition} {run} {allowed} /></Section>
          {/if}
          {#if ended}
            <Section id="result" title="Result">
              {#if run.summary}<WorkflowMarkdown text={run.summary} reading />{:else}<p class="text-muted-foreground">No result was written down.</p>{/if}
              {#if criteria.length}
                <div id="acceptance" class="mt-5 scroll-mt-20">
                  <h3 class="section-label mb-1">{met} of {criteria.length} checks met</h3>
                  <ul aria-label="Acceptance checks">
                    {#each criteria as criterion (criterion.id)}
                      <li>
                        <OpenRow title={run.document?.goal.success_criteria.find((entry) => entry.id === criterion.id)?.text ?? criterion.id} open={criterion.status !== "met"} light bodyClass="pl-[1.625rem] pt-0">
                          {#snippet leading()}{@render criterionMark(criterion.status)}{/snippet}
                          <p class="[overflow-wrap:anywhere]">{criterion.reason ?? "No reason was given."}</p>
                          {#if criterion.evidence_ids?.length}<p class="break-words text-caption text-muted-foreground">Evidence: {criterion.evidence_ids.join(", ")}</p>{/if}
                        </OpenRow>
                      </li>
                    {/each}
                  </ul>
                </div>
              {/if}
            </Section>
          {/if}
          {#if (run.open_items?.length || (ended && troubled.length) || unloaded) && !neverRan}
            <Section id="open-work" title="Still open">
              <ul class="space-y-2">
                {#each run.open_items ?? [] as item, i (i)}<li class="flex items-baseline gap-2.5"><StatusDot state="attention" class="translate-y-[-1px]" /><WorkflowValue value={item} /></li>{/each}
                {#if ended}{#each troubled as task (task.task_id)}<li class="flex items-baseline gap-2.5"><StatusDot state={task.status === "failed" ? "failed" : "attention"} class="translate-y-[-1px]" /><span class="min-w-0 [overflow-wrap:anywhere]">{task.title}: {taskWord(task.status)?.text.toLowerCase()}{#if task.reason}. {task.reason}{/if}</span></li>{/each}{/if}
                {#if unloaded}<li class="text-muted-foreground">{unloaded} more {unloaded === 1 ? "task has" : "tasks have"} issues further down the list.</li>{/if}
              </ul>
              {#if troubled.some((task) => task.status === "uncertain")}<p class="mt-2 text-body-sm text-muted-foreground">An unclear attempt has to be checked before another one can start.</p>{/if}
            </Section>
          {/if}
          {#if Object.keys(facts).length}<Section id="handover" title="Handover"><ValueFacts values={facts} label="Result facts" flatten="handover" /></Section>{/if}
          {#if run.status === "pending" || neverRan}
            {#if run.document && !run.preparation?.summary}<Section id="tasks" title="Planned tasks"><TaskSequence document={run.document} label="Planned tasks" /></Section>{/if}
          {:else}
            <Section id="tasks" title="Tasks">
              {#snippet actions()}<StepsBar done={succeeded} {total} label={`${succeeded} of ${total} tasks succeeded`} class="text-body-sm text-muted-foreground" />{/snippet}
              {#if taskPages.isError}<div class="mb-3"><StateBlock state="stale" cause={taskPages.error} message="Could not load all tasks." onRetry={() => taskPages.refetch()} /></div>{/if}
              <RunTasks {run} {tasks} />
              {#if taskPages.hasNextPage}<Button class="mt-3" size="sm" variant="outline" disabled={taskPages.isFetchingNextPage} onclick={() => taskPages.fetchNextPage()}>More tasks</Button>{/if}
            </Section>
          {/if}
          {#if ended || run.evaluation?.draft}<Section id="evaluation" title="Evaluation"><RunEvaluation {run} /></Section>{/if}
          <div>
            {#if run.status !== "pending" && run.preparation?.summary}
              <MoreOptions label="What was asked" summary={run.preparation.confirmation ? `confirmed ${relativeTime(run.preparation.confirmation.time)}` : undefined}>
                <RunSummary {run} />
                {#if run.preparation.confirmation?.user_confirmation}<p class="whitespace-pre-wrap text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{run.preparation.confirmation.user_confirmation}</p>{/if}
              </MoreOptions>
            {:else if run.status !== "pending" && Object.keys(run.inputs).length}
              <MoreOptions label="Answers for this run"><ValueFacts values={run.inputs} label="Run inputs" /></MoreOptions>
            {/if}
            <div id="history" class="scroll-mt-20"><RunHistory runId={run.run_id} {tasks} bind:open={historyOpen} /></div>
          </div>
        </div>
        <aside class="min-w-0 space-y-6" aria-label="About this run"><RunFacts {run} /></aside>
      </div>
    </div>
  {/if}
</PageShell>
