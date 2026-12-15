<script lang="ts">
  /**
   * Plans (pattern "List"): long tasks agents carry out in steps. The verdict
   * counts what needs the operator over every plan (asked decisions, a lost
   * coordinator: C1), never over the filtered page. Filters and the page cursor
   * live in the URL, so Back from a plan restores the list.
   */
  import { untrack } from "svelte";
  import { createMutation, createQuery, keepPreviousData, useQueryClient } from "@tanstack/svelte-query";
  import { PageShell, Toolbar, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { fetchProjects, projectKeys } from "#lib/api/projects.ts";
  import { plansApi, planKeys, LIST_PARAMS } from "#lib/api/plans.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import PlanList from "#lib/components/plans/PlanList.svelte";
  import { plansVerdict, type PlansRead } from "#lib/components/plans/plans-verdict.ts";
  import { PLAN_STATE_FILTERS, takeoverDueAt } from "#lib/components/plans/plan-model.ts";

  const canRead = $derived($authStore.can("plans.read"));
  const canManage = $derived($authStore.can("plans.manage"));
  const filterState = new UrlFilters({ q: "", project: "", state: "", attention: "", cursor: "" });
  // The cursor rides along in the URL so Back restores the page; any other filter resets it.
  const criteria = $derived(JSON.stringify({ ...filterState.values, cursor: "" }));
  let seen = untrack(() => criteria);
  $effect(() => { const now = criteria; if (now !== seen) { seen = now; filterState.values.cursor = ""; } });
  const filterValues = $derived(Object.fromEntries(LIST_PARAMS.filter((key) => key in filterState.values).map((key) => [key, (filterState.values as Record<string, string>)[key]])));

  const qc = useQueryClient();
  const list = createQuery(() => ({ queryKey: planKeys.list(filterValues), queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.list(filterValues, signal), enabled: canRead, placeholderData: keepPreviousData }));
  const summary = createQuery(() => ({ queryKey: planKeys.summary, queryFn: ({ signal }: { signal: AbortSignal }) => plansApi.list({ limit: 1 }, signal), enabled: canRead }));
  const projects = createQuery(() => ({ queryKey: projectKeys.list, queryFn: fetchProjects, enabled: canRead && $authStore.can("projects.read") }));
  // A detached coordinator counts as lost five minutes later, and no event says so: look once then.
  $effect(() => {
    const dues = (list.data?.items ?? []).map((plan) => takeoverDueAt(plan)).filter((at): at is string => !!at).map((at) => Date.parse(at)).filter((at) => at > Date.now());
    if (!dues.length) return;
    const timer = setTimeout(() => { void list.refetch(); void summary.refetch(); }, Math.min(...dues) - Date.now() + 1000);
    return () => clearTimeout(timer);
  });

  const enabled = $derived(summary.data?.enabled ?? list.data?.enabled);
  const toggle = createMutation(() => ({ mutationFn: (next: boolean) => plansApi.setEnabled(next), onSuccess: () => qc.invalidateQueries({ queryKey: ["plans"] }) }));

  const read = $derived<PlansRead>(!canRead ? { status: "denied" } : summary.data ? (summary.data.enabled === false && summary.data.items.length === 0 && summary.data.active === 0 ? { status: "off" } : { status: "ok", waiting: summary.data.needs_operator, active: summary.data.active }) : summary.isError ? { status: "error" } : { status: "pending" });
  const verdict = $derived(plansVerdict(read));
  const projectOptions = $derived([{ value: "", label: "All projects" }, ...(projects.data?.projects ?? []).map((project) => ({ value: project.slug, label: project.slug }))]);
  const stateOptions = PLAN_STATE_FILTERS;
  const empty = $derived(list.isSuccess && !list.data.items.length && !filterState.active);
</script>

<PageShell
  title="Plans"
  {verdict}
  width="wide"
  toggle={canRead && enabled !== undefined ? { label: "Plans module", checked: enabled, disabled: !canManage || toggle.isPending, disabledReason: canManage ? undefined : "Switching the module needs plans.manage.", onChange: (next) => toggle.mutate(next) } : undefined}
>
  {#if !canRead}
    <StateBlock state="denied" message="Plans are not available to this account" capability="plans.read" />
  {:else if list.isSuccess && enabled === false && empty}
    <StateBlock state="disabled" message="Plans are switched off" description="No new plan can be created. Plans that already exist stay readable and can finish.">
      {#snippet action()}{#if canManage}<Button variant="outline" onclick={() => toggle.mutate(true)} disabled={toggle.isPending}>Turn plans on</Button>{/if}{/snippet}
    </StateBlock>
  {:else}
    <Toolbar bind:search={filterState.values.q} searchPlaceholder="Find plans" count={list.data ? `${list.data.items.length} on this page` : undefined} filtersActive={filterState.active} onClearFilters={() => filterState.clear()}>
      {#snippet filters()}
        <SimpleSelect aria-label="Project" bind:value={filterState.values.project} options={projectOptions} class="w-40" />
        <SimpleSelect aria-label="State" bind:value={filterState.values.state} options={stateOptions} class="w-40" />
        <label class="flex min-h-9 items-center gap-2 text-body-sm"><Checkbox checked={filterState.values.attention === "1"} onCheckedChange={(next) => (filterState.values.attention = next ? "1" : "")} />Needs you</label>
      {/snippet}
    </Toolbar>
    <PlanList items={list.data?.items} loading={list.isFetching && !list.data} error={list.error} onRetry={() => void list.refetch()} filtered={filterState.active} onClearFilters={() => filterState.clear()} />
    <div class="flex gap-2">
      {#if filterState.values.cursor}<Button variant="outline" onclick={() => (filterState.values.cursor = "")}>First page</Button>{/if}
      {#if list.data?.next_cursor != null}<Button variant="outline" onclick={() => (filterState.values.cursor = String(list.data!.next_cursor))}>Next page</Button>{/if}
    </div>
  {/if}
</PageShell>
