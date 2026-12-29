<script lang="ts">
  /**
   * Plans (pattern "List"): the long tasks agents carry out in steps, those that wait for the operator on top.
   * With more than ten plans the list is cut into tabs and opens at the work under way (PLN-2).
   * The verdict counts over every plan (C1), never over the filtered page.
   */
  import { createMutation, createQuery, keepPreviousData, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { sharedDenial } from "#lib/api/access-denied.ts";
  import { hostDaemonsQuery } from "#lib/api/hostDaemons.ts";
  import { plansApi, planKeys, type PlanView } from "#lib/api/plans.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";
  import StartAgentSheet from "#lib/components/agents/StartAgentSheet.svelte";
  import TabNav from "#lib/components/layout/TabNav.svelte";
  import { FilterMenu, Notice, PageShell, SaveState, StateBlock, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import { groupPlans, PLAN_GROUPS, PLAN_STATE_FILTERS, PLAN_VIEWS, plansTotal, startView, TABS_ABOVE, takeoverDueAt, TIDY_INSTRUCTION } from "#lib/components/plans/plan-model.ts";
  import { plansVerdict, type PlansRead } from "#lib/components/plans/plans-verdict.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import ObjectList from "#lib/components/workflows/ObjectList.svelte";
  import Pager from "#lib/components/workflows/Pager.svelte";
  import StepsBar from "#lib/components/workflows/StepsBar.svelte";
  import { recheckAt } from "#lib/components/workflows/helpers.ts";
  import { PagedFilters } from "#lib/components/workflows/paged-filters.svelte.ts";
  import { RUN_TONE } from "#lib/components/workflows/run-state.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const canRead = $derived($authStore.can("plans.read"));
  const canManage = $derived($authStore.can("plans.manage"));
  const narrowed = new PagedFilters({ q: "", project: "", state: "", attention: "", cursor: "" });

  const client = useQueryClient();
  const summary = createQuery(() => ({ queryKey: planKeys.summary, queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.list({ limit: 1 }, signal), enabled: canRead }));
  // The start tab is chosen once: an agent that leaves while somebody reads does not turn the page over.
  let start = $state<PlanView | null>(null);
  $effect(() => { if (!start && summary.data) start = startView(summary.data.views); });
  const tabbed = $derived(plansTotal(summary.data?.views) > TABS_ABOVE);
  const linked = $derived(PLAN_VIEWS.find(({ id }) => id === page.url.searchParams.get("view"))?.id);
  // A link to one state, or to all that needs you, is about every plan, whichever tab it stands in.
  const view = $derived<PlanView | undefined>(tabbed ? (linked ?? (narrowed.values.state || narrowed.values.attention ? undefined : (start ?? undefined))) : undefined);
  // The rows are asked for once it is known which ones; without the summary the list comes whole.
  const ready = $derived(!summary.isPending && (!tabbed || !!start));
  const asked = $derived({ ...narrowed.query, ...(view ? { view } : {}) });
  const list = createQuery(() => ({ queryKey: planKeys.list(asked), queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.list(asked, signal), enabled: canRead && ready, placeholderData: keepPreviousData }));
  /** The address of a tab: search, project and "Needs you" go with it, a state belongs to one tab and stays behind. */
  function address(id: PlanView): string {
    const query = new URLSearchParams({ view: id });
    for (const key of ["q", "project", "attention"] as const) if (narrowed.values[key]) query.set(key, narrowed.values[key]);
    return `${resolve("plans")}?${query}`;
  }
  const counts = $derived(list.data?.views ?? summary.data?.views);
  const tabs = $derived(PLAN_VIEWS.map(({ id, label }) => ({ href: address(id), label, active: view === id, badge: counts?.[id].total, waiting: counts?.[id].needs_operator })));

  const projects = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects, enabled: canRead && $authStore.can("projects.read") }));
  // A detached coordinator counts as lost five minutes later, and no event says so: look once then.
  $effect(() => recheckAt(list.data?.items.map(takeoverDueAt), () => { void list.refetch(); void summary.refetch(); }));

  const refusal = $derived(sharedDenial([list, summary]));
  const rows = $derived(groupPlans(list.data?.items ?? []));
  const enabled = $derived(summary.data?.enabled ?? list.data?.enabled);
  // The server lists archived plans only when asked, so an empty list looks for them and offers the way there.
  const bare = $derived(summary.data?.items.length === 0);
  const archived = createQuery(() => ({ queryKey: planKeys.list({ archived: "1", limit: 1 }), queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.list({ archived: "1", limit: 1 }, signal), enabled: canRead && bare }));
  const kept = $derived(bare && !!archived.data?.items.length);
  /** Nothing to list, search or filter. */
  const nothing = $derived(bare && !narrowed.active && !narrowed.values.cursor);
  /** The list never arrived: there is nothing to search either (INT-7). */
  const lost = $derived(list.isError && !list.data && !narrowed.active);
  const toggle = createMutation(() => ({ mutationFn: (next: boolean) => plansApi.setEnabled(next), onSuccess: () => client.invalidateQueries({ queryKey: planKeys.all }) }));
  const read = $derived<PlansRead>(!canRead || refusal ? { status: "denied" } : summary.data ? { status: "ok", waiting: summary.data.needs_operator } : summary.isError ? { status: "error" } : { status: "pending" });

  /** A tab that holds one group says its name already. */
  const single = $derived(!!view && new Set(rows.map(({ state }) => state.group)).size === 1);
  const group = (id: string) => (single && id !== "waiting" && id !== "resting" ? { id, label: "" } : PLAN_GROUPS.find((entry) => entry.id === id)!);

  // An agent that looks through the plans nobody works on (Skill plan-tidy). Starting it is remote work on a host.
  const canTidy = $derived(canManage && $authStore.can("agent_messaging.manage") && (summary.data?.views.open.total ?? 0) > 0 && (!view || view === "open"));
  const daemons = hostDaemonsQuery(() => canTidy);
  let tidying = $state(false);
  // A project the server did not list stays choosable while it is set.
  const slugs = $derived([...new Set([...(projects.data?.projects ?? []).map((project) => project.slug), narrowed.values.project])].filter(Boolean));
</script>

{#snippet turnOn()}{#if canManage}<Button variant="outline" size="sm" disabled={toggle.isPending} onclick={() => toggle.mutate(true)}>Turn plans on</Button>{/if}{/snippet}
{#snippet choice(label: string, key: "project" | "state" | "attention", options: { value: string; label: string }[])}
  <div class="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-3"><span class="text-body-sm text-muted-foreground" aria-hidden="true">{label}</span><SimpleSelect aria-label={label} bind:value={narrowed.values[key]} {options} /></div>
{/snippet}

<PageShell
  title="Plans"
  verdict={bare || (list.isError && !list.data) ? undefined : plansVerdict(read)}
  phoneVerdict="hidden"
  width="wide"
  inlineActions
  toggle={canRead && enabled !== undefined ? { label: "Plans", checked: enabled, disabled: !canManage || toggle.isPending, disabledReason: canManage ? undefined : "Switching this needs plans.manage.", hint: "Off: no new plans. Plans under way can finish.", onChange: (next) => toggle.mutate(next) } : undefined}
>
  {#if !canRead || refusal}
    <StateBlock state="denied" message={refusal ? undefined : "Plans are not available to this account"} capability={refusal?.capability ?? "plans.read"} />
  {:else}
    {#if toggle.error}<SaveState error={toggle.error} />{/if}
    {#if enabled === false && nothing && !kept}<StateBlock state="disabled" message="Plans are off" description="No new plan can be created." action={turnOn} />
    {:else}
      {#if enabled === false}<Notice title="Plans are off" description="No new plan can be created. Plans under way can finish." action={turnOn} />{/if}
      {#if tabbed}<TabNav items={tabs} aria-label="Plans by progress" />{/if}
      {#if !nothing && !lost}<Toolbar bind:search={narrowed.values.q} searchPlaceholder="Search plans" count={narrowed.found(list.data)}>
        {#snippet filters()}
          <FilterMenu active={narrowed.set("project", "state", "attention")} onClear={() => narrowed.clear("project", "state", "attention")}>
            <div class="space-y-2">
              {@render choice("Show", "attention", [{ value: "", label: "Every plan" }, { value: "1", label: "Needs you" }])}
              {@render choice("Project", "project", [{ value: "", label: "Any project" }, ...slugs.map((slug) => ({ value: slug, label: slug }))])}
              {@render choice("State", "state", PLAN_STATE_FILTERS)}
            </div>
          </FilterMenu>
        {/snippet}
        {#snippet actions()}{#if canTidy}<Button variant="outline" size="sm" aria-haspopup="dialog" onclick={() => (tidying = true)}>Check unfinished plans</Button>{/if}{/snippet}
      </Toolbar>{/if}
      <ObjectList
        items={list.data ? rows : undefined} key={({ plan }) => plan.id} name={({ plan }) => plan.title} href={({ plan }) => resolve(`plans/${plan.id}`)}
        dot={({ state }) => state.dot} group={({ state }) => group(state.group)}
        loading={list.isPending || list.isPlaceholderData} error={list.error} onRetry={() => list.refetch()} filtered={narrowed.active} onClearFilters={() => narrowed.clear()}
        caption="Plans" columns={3} nameHead="Plan" nameWidth="w-[52%]"
        emptyTitle={kept ? "Every plan is archived" : (PLAN_VIEWS.find(({ id }) => id === view)?.empty ?? "No plans yet")} emptyDescription={kept || view ? undefined : "An agent creates one for a long task, then it appears here."}
      >
        {#snippet emptyAction()}{#if kept}<Button variant="outline" onclick={() => (narrowed.values.state = "completed")}>Show finished plans</Button>{/if}{/snippet}
        {#snippet head()}<Table.Head>State</Table.Head><Table.Head>Steps</Table.Head><Table.Head>Last change</Table.Head>{/snippet}
        {#snippet after({ plan })}{plan.project?.slug ?? ""}{/snippet}
        {#snippet cells({ plan, state })}
          <Table.Cell class="text-body-sm {RUN_TONE[state.tone]}"><span data-testid={plan.operator_decisions ? "plan-waiting" : plan.coordinator_lost ? "plan-coordinator-lost" : undefined}>{state.text}</span></Table.Cell>
          <Table.Cell class="text-body-sm text-muted-foreground">{#if plan.steps.total}<StepsBar done={plan.steps.accepted} total={plan.steps.total} label={`${plan.steps.accepted} of ${plan.steps.total} steps accepted`} />{:else}None yet{/if}</Table.Cell>
          <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={plan.updated_at} /></Table.Cell>
        {/snippet}
        {#snippet time({ plan })}<Timestamp value={plan.updated_at} />{/snippet}
        {#snippet line({ plan, state })}
          <span class={RUN_TONE[state.tone]}>{state.text}</span>
          {#if plan.steps.total}<span class="tabular-nums">{plan.steps.accepted} of {plan.steps.total} steps</span>{/if}
          {#if plan.project?.slug}<span class="min-w-24 flex-1 basis-0 truncate">{plan.project.slug}</span>{/if}
        {/snippet}
      </ObjectList>
      <Pager cursor={narrowed.values.cursor} next={list.data?.next_cursor} busy={list.isPlaceholderData} onPage={(cursor) => (narrowed.values.cursor = cursor)} />
    {/if}
  {/if}
</PageShell>

{#if canTidy || tidying}
  <StartAgentSheet bind:open={tidying} hosts={daemons.data?.hosts ?? []} stale={daemons.isError || !daemons.dataUpdatedAt} onrefresh={() => void daemons.refetch()} refreshing={daemons.isFetching}
    instruction={TIDY_INSTRUCTION} onstarted={(id) => void goto(`${resolve("agents")}?remote=${encodeURIComponent(id)}`)} />
{/if}
