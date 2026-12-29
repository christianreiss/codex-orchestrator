<script lang="ts">
  /**
   * One plan (PLN-1): how it stands, what it needs from the operator with the answer in place, its steps live,
   * its goal and decisions; the order, resources and journal fold. One query under the `plan` root carries it,
   * which `plan.changed` refreshes, so nothing here steals the focus.
   */
  import { tick } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { hostsListQueryOptions } from "#lib/api/hosts.ts";
  import { plansApi, planKeys } from "#lib/api/plans.ts";
  import { consolePrincipal } from "#lib/components/board/board-model.ts";
  import { MoreOptions, Notice, PageShell, Section, StateBlock, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import AssignCoordinatorSheet from "#lib/components/plans/AssignCoordinatorSheet.svelte";
  import PlanActions from "#lib/components/plans/PlanActions.svelte";
  import PlanAsked from "#lib/components/plans/PlanAsked.svelte";
  import PlanComplaints from "#lib/components/plans/PlanComplaints.svelte";
  import PlanDecisions from "#lib/components/plans/PlanDecisions.svelte";
  import PlanFacts from "#lib/components/plans/PlanFacts.svelte";
  import PlanGoal from "#lib/components/plans/PlanGoal.svelte";
  import PlanJournal from "#lib/components/plans/PlanJournal.svelte";
  import PlanLedger from "#lib/components/plans/PlanLedger.svelte";
  import PlanOrder from "#lib/components/plans/PlanOrder.svelte";
  import PlanSteps from "#lib/components/plans/PlanSteps.svelte";
  import { decisionSections, planState, takeoverDueAt, type PlanAgent } from "#lib/components/plans/plan-model.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import StepsBar from "#lib/components/workflows/StepsBar.svelte";
  import WorkflowMarkdown from "#lib/components/workflows/WorkflowMarkdown.svelte";
  import { recheckAt } from "#lib/components/workflows/helpers.ts";
  import { RUN_TONE } from "#lib/components/workflows/run-state.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { setPageLabel } from "#lib/stores/page-label.ts";
  import { scrollToAnchor } from "#lib/utils/anchor.ts";
  import { followHash } from "#lib/utils/follow-hash.svelte.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const id = $derived(page.params.id ?? "");
  const canRead = $derived($authStore.can("plans.read"));
  const canManage = $derived($authStore.can("plans.manage"));
  const canReview = $derived($authStore.can("plans.review"));
  const shown = new UrlFilters({ ledger: "" });
  const detail = createQuery(() => ({ queryKey: planKeys.detail(id), queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.get(id, signal), enabled: canRead && !!id }));
  const hosts = createQuery(() => ({ ...hostsListQueryOptions(), enabled: $authStore.can("hosts.read") }));
  const addresses = agentMessagingAddressesQuery(() => $authStore.can("agent_messaging.read"));
  const plan = $derived(canRead ? detail.data : undefined);
  $effect(() => { if (plan?.plan.title) return setPageLabel(page.url.pathname, plan.plan.title); });
  // A detached coordinator becomes "lost" five minutes later without an event: look once then.
  $effect(() => recheckAt([plan ? takeoverDueAt({ state: plan.plan.state, coordinator: plan.coordinator }) : null], () => detail.refetch()));

  const hostName = (hostId: number | null) => (hostId === null ? null : (hosts.data?.hosts.find((host) => host.id === hostId)?.fqdn ?? null));
  function agentOf(addressId: string): PlanAgent {
    const address = addresses.data?.addresses.find((entry) => entry.id === addressId);
    if (address) return { name: address.name || address.alias || address.username, engine: address.engine, host: address.fqdn };
    const known = plan?.coordinator?.address_id === addressId ? plan.coordinator : null;
    return { name: known?.name ?? `Agent ${addressId.slice(0, 8)}`, engine: known?.engine, host: known ? hostName(known.host_id) : null };
  }

  const now = $derived(plan ? planState(plan.list) : null);
  const steps = $derived(plan?.list.steps ?? { accepted: 0, total: 0 });
  const done = $derived(plan?.plan.state === "completed");
  const sections = $derived(decisionSections(plan?.decisions ?? [], done));
  const asks = $derived(sections.asked.length);
  const settled = $derived(sections.decided.length + sections.open.length + sections.answered.length + sections.withdrawn.length > 0);
  const complaints = $derived(plan?.complaints ?? []);
  const open = $derived(complaints.filter((complaint) => complaint.state === "open"));
  const closed = $derived(complaints.filter((complaint) => complaint.state !== "open"));
  const left = $derived(plan?.force_close?.leftovers.length ?? 0);

  let assigning = $state(false);
  const unfolded = $state({ order: false, ledger: !!shown.values.ledger, journal: false, closed: false });
  async function showResources(): Promise<void> {
    unfolded.ledger = true;
    await tick();
    scrollToAnchor("ledger");
  }
  followHash(async (hash) => {
    const name = { "#base": "order", "#ledger": "ledger", "#left-behind": "ledger", "#journal": "journal" }[hash] as keyof typeof unfolded | undefined;
    if (name) unfolded[name] = true;
  });
</script>

{#snippet standing()}
  {#if plan && now}
    <div class="fact-line min-w-0">
      <span class="inline-flex items-baseline gap-2">{#if now.dot}<StatusDot state={now.dot} class="translate-y-[-1px]" />{/if}<span class={now.tone === "plain" ? "font-medium text-foreground" : RUN_TONE[now.tone]} data-testid="plan-state">{asks ? `${asks} ${asks === 1 ? "decision waits" : "decisions wait"} for you` : plan.list.coordinator_lost ? "Needs you" : now.text}</span></span>
      {#if done && steps.total}<span class="tabular-nums">{steps.accepted} of {steps.total} steps</span>{/if}
      <span>{#if plan.plan.completed_at}<Timestamp value={plan.plan.completed_at} live />{:else}last change <Timestamp value={plan.plan.updated_at} live />{/if}</span>
    </div>
  {/if}
{/snippet}

<PageShell title={plan?.plan.title ?? "Plan"} status={plan ? standing : undefined} inlineActions>
  {#snippet actions()}{#if plan && canManage}<PlanActions plan={plan.plan} />{/if}{/snippet}

  {#if !canRead}<StateBlock state="denied" message="Plans are not available to this account" capability="plans.read" />
  {:else if detail.isPending}<StateBlock state="loading" message="Loading the plan" rows={6} />
  {:else if detail.isError}<StateBlock state={plan ? "stale" : "error"} cause={detail.error} message={plan ? "Could not refresh this plan." : `Could not load the plan: ${detail.error.message}`} onRetry={() => void detail.refetch()} />{/if}

  {#if plan}
    {@const resting = plan.list.standing === "resting"}
    {#if plan.list.coordinator_lost || resting}
      <!-- For three days this is something to act on; then the plan just lies there, and stays as it is. -->
      <Notice tone={resting ? undefined : "warning"} title={resting ? "Untouched for 3 days" : "Coordinator not connected"} description={plan.coordinator ? `Nobody continues this plan until ${agentOf(plan.coordinator.address_id).name} is back or another agent takes over.` : "Nobody continues this plan until an agent takes over."} testId={resting ? "plan-resting" : "plan-coordinator-lost"}>
        {#snippet action()}{#if canManage}<Button size="sm" variant="outline" onclick={() => (assigning = true)}>Assign coordinator</Button>{/if}{/snippet}
      </Notice>
    {/if}
    {#if plan.force_close}
      <Notice title="Force closed" description={plan.force_close.reason} testId="plan-force-closed">
        {#if left}<p class="text-body-sm text-muted-foreground">{left === 1 ? "One thing it created was" : `${left} things it created were`} not cleaned up.</p>{/if}
        {#snippet action()}{#if left}<Button size="sm" variant="outline" onclick={showResources}>Show resources</Button>{/if}{/snippet}
      </Notice>
    {/if}

    <div class="@container pt-2">
      <div class="grid grid-cols-1 gap-x-12 gap-y-8 @4xl:grid-cols-[minmax(0,1fr)_18rem]">
        <div class="min-w-0 space-y-9">
          {#if asks}<PlanAsked project={plan.base.project?.slug ?? null} decisions={sections.asked} me={consolePrincipal($authStore.user)} canAnswer={$authStore.can("projects.participate")} />{/if}
          {#if plan.report}
            <Section title="Result" id="report">
              <WorkflowMarkdown text={plan.report.summary} reading />
              {#if plan.report.checks?.total}<p class="mt-2 text-body-sm text-muted-foreground">{plan.report.checks.total} checks recorded{plan.report.checks.failed ? `, ${plan.report.checks.failed} not passing` : ""}</p>{/if}
            </Section>
          {/if}
          <Section title="Steps" id="steps">
            {#snippet actions()}{#if steps.total}<StepsBar done={steps.accepted} total={steps.total} label={`${steps.accepted} of ${steps.total} steps accepted`} class="text-body-sm text-muted-foreground" />{/if}{/snippet}
            {#key plan.plan.id}<PlanSteps {plan} {agentOf} {canReview} />{/key}
          </Section>
          {#if plan.target}<Section title="Goal" id="target"><PlanGoal target={plan.target} /></Section>{/if}
          {#if settled}<Section title="Decisions" id="decisions"><PlanDecisions planId={plan.plan.id} {sections} closed={done} {canReview} /></Section>{/if}
          {#if open.length}<Section title="Complaints" id="complaints"><PlanComplaints complaints={open} label="Complaints" /></Section>{/if}
          <div>
            <div id="base" class="scroll-mt-20"><MoreOptions label="What was asked" bind:open={unfolded.order} summary={plan.base.requester?.display ? `by ${plan.base.requester.display}` : undefined}><div class="space-y-4 pb-6"><PlanOrder base={plan.base} /></div></MoreOptions></div>
            {#if closed.length}<MoreOptions label="Closed complaints" bind:open={unfolded.closed}><div class="pb-6"><PlanComplaints complaints={closed} label="Closed complaints" /></div></MoreOptions>{/if}
            <div id="ledger" class="scroll-mt-20"><MoreOptions label="Resources" bind:open={unfolded.ledger} summary="what the plan created"><div class="space-y-2 pb-6"><PlanLedger ledger={plan.ledger} filter={shown.values.ledger} onFilter={(value) => (shown.values.ledger = value)} {hostName} /></div></MoreOptions></div>
            <div id="journal" class="scroll-mt-20"><MoreOptions label="Journal" bind:open={unfolded.journal} summary={plan.journal_tail.at(-1)?.text}><PlanJournal planId={plan.plan.id} journalSeq={plan.plan.journal_seq} /></MoreOptions></div>
          </div>
        </div>
        <aside class="min-w-0 space-y-6" aria-label="About this plan"><PlanFacts {plan} {agentOf} {hostName} /></aside>
      </div>
    </div>
  {/if}
</PageShell>

{#if plan}<AssignCoordinatorSheet bind:open={assigning} planId={plan.plan.id} currentAddressId={plan.coordinator?.address_id ?? null} />{/if}
