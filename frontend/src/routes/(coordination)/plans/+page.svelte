<script lang="ts">
  /**
   * Plans (pattern "List"): the long tasks agents carry out in steps, those that wait for the operator on top.
   * The verdict counts over every plan (C1), never over the filtered page.
   */
  import { MediaQuery } from "svelte/reactivity";
  import { createMutation, createQuery, keepPreviousData, useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { sharedDenial } from "#lib/api/access-denied.ts";
  import { plansApi, planKeys } from "#lib/api/plans.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";
  import { FilterMenu, FilterOptions, Notice, PageShell, SaveState, SegmentedControl, StateBlock, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import { groupPlans, PLAN_STATE_FILTERS, takeoverDueAt } from "#lib/components/plans/plan-model.ts";
  import { plansVerdict, type PlansRead } from "#lib/components/plans/plans-verdict.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import ObjectList from "#lib/components/workflows/ObjectList.svelte";
  import Pager from "#lib/components/workflows/Pager.svelte";
  import StepsBar from "#lib/components/workflows/StepsBar.svelte";
  import { recheckAt } from "#lib/components/workflows/helpers.ts";
  import { PagedFilters } from "#lib/components/workflows/paged-filters.svelte.ts";
  import { RUN_GROUPS, RUN_TONE } from "#lib/components/workflows/run-state.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const canRead = $derived($authStore.can("plans.read"));
  const canManage = $derived($authStore.can("plans.manage"));
  const narrowed = new PagedFilters({ q: "", project: "", state: "", attention: "", cursor: "" });
  const phone = new MediaQuery("max-width: 639px");

  const client = useQueryClient();
  const list = createQuery(() => ({ queryKey: planKeys.list(narrowed.query), queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.list(narrowed.query, signal), enabled: canRead, placeholderData: keepPreviousData }));
  const summary = createQuery(() => ({ queryKey: planKeys.summary, queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.list({ limit: 1 }, signal), enabled: canRead }));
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

  type View = "all" | "needs" | "active";
  const VIEWS: { value: View; label: string }[] = [{ value: "all", label: "All" }, { value: "needs", label: "Needs you" }, { value: "active", label: "Active" }];
  const view = $derived<View>(narrowed.values.attention ? "needs" : narrowed.values.state === "active" ? "active" : "all");
  function show(next: View): void {
    narrowed.values.attention = next === "needs" ? "1" : "";
    narrowed.values.state = next === "active" ? "active" : narrowed.values.state === "active" ? "" : narrowed.values.state;
  }
  // What the segments already show is not counted again on the Filter button.
  const hidden = $derived(narrowed.set("project") + (view === "active" ? 0 : narrowed.set("state")) + (phone.current && view !== "all" ? 1 : 0));
  // A project the server did not list stays choosable while it is set.
  const slugs = $derived([...new Set([...(projects.data?.projects ?? []).map((project) => project.slug), narrowed.values.project])].filter(Boolean));
</script>

{#snippet turnOn()}{#if canManage}<Button variant="outline" size="sm" disabled={toggle.isPending} onclick={() => toggle.mutate(true)}>Turn plans on</Button>{/if}{/snippet}
{#snippet choice(label: string, key: "project" | "state", options: { value: string; label: string }[])}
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
    {#if enabled === false && nothing && !kept}<StateBlock state="disabled" message="Plans are switched off" description="No new plan can be created." action={turnOn} />
    {:else}
      {#if enabled === false}<Notice title="Plans are switched off" description="No new plan can be created. Plans under way can finish." action={turnOn} />{/if}
      {#if !nothing && !lost}<Toolbar bind:search={narrowed.values.q} searchPlaceholder="Search plans" count={narrowed.found(list.data)}>
        {#snippet filters()}
          {#if !phone.current}<SegmentedControl label="Show plans" options={VIEWS} value={view} onChange={show} />{/if}
          <FilterMenu active={hidden} onClear={() => { if (phone.current) show("all"); narrowed.clear("project", ...(view === "active" ? [] : ["state" as const])); }}>
            {#if phone.current}<FilterOptions label="Show plans" options={VIEWS} value={view} onChange={show} />{/if}
            <div class="space-y-2">
              {@render choice("Project", "project", [{ value: "", label: "Any project" }, ...slugs.map((slug) => ({ value: slug, label: slug }))])}
              {@render choice("State", "state", PLAN_STATE_FILTERS)}
            </div>
          </FilterMenu>
        {/snippet}
      </Toolbar>{/if}
      <ObjectList
        items={list.data ? rows : undefined} key={({ plan }) => plan.id} name={({ plan }) => plan.title} href={({ plan }) => resolve(`plans/${plan.id}`)}
        dot={({ state }) => state.dot} group={({ state }) => RUN_GROUPS.find((group) => group.id === state.group)!}
        loading={list.isPending || list.isPlaceholderData} error={list.error} onRetry={() => list.refetch()} filtered={narrowed.active} onClearFilters={() => narrowed.clear()}
        caption="Plans" columns={3} nameHead="Plan" nameWidth="w-[52%]"
        emptyTitle={kept ? "Every plan is archived" : "No plans yet"} emptyDescription={kept ? undefined : "An agent creates one for a long task, then it appears here."}
      >
        {#snippet emptyAction()}{#if kept}<Button variant="outline" onclick={() => (narrowed.values.state = "completed")}>Show finished plans</Button>{/if}{/snippet}
        {#snippet head()}<Table.Head>State</Table.Head><Table.Head>Steps</Table.Head><Table.Head>Last change</Table.Head>{/snippet}
        {#snippet after({ plan })}{plan.project?.slug ?? ""}{/snippet}
        {#snippet cells({ plan, state })}
          <Table.Cell class="text-body-sm {RUN_TONE[state.tone]}"><span data-testid={plan.operator_decisions ? "plan-waiting" : plan.coordinator_lost ? "plan-coordinator-lost" : undefined}>{state.text}</span></Table.Cell>
          <Table.Cell class="text-body-sm text-muted-foreground">{#if plan.steps.total}<StepsBar done={plan.steps.accepted} total={plan.steps.total} label={`${plan.steps.accepted} of ${plan.steps.total} steps accepted`} />{:else}None yet{/if}</Table.Cell>
          <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={plan.updated_at} /></Table.Cell>
        {/snippet}
        {#snippet time({ plan })}<Timestamp value={plan.updated_at} compact />{/snippet}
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
