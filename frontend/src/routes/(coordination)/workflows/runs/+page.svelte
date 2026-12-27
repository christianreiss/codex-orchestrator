<script lang="ts">
  /** Runs, the second tab of the Workflows page: what waits for the operator first, then work under way, then history. */
  import { createQuery, keepPreviousData } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Play from "@lucide/svelte/icons/play";
  import { sharedDenial } from "#lib/api/access-denied.ts";
  import { workflowsApi, workflowRunKeys, workflowKeys } from "#lib/api/workflows.ts";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { FilterMenu, PageShell, StateBlock, Timestamp, Toolbar } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import ModuleNotice from "#lib/components/workflows/ModuleNotice.svelte";
  import ObjectList from "#lib/components/workflows/ObjectList.svelte";
  import Pager from "#lib/components/workflows/Pager.svelte";
  import WorkflowTabs from "#lib/components/workflows/WorkflowTabs.svelte";
  import { recheckAt, statusLabel } from "#lib/components/workflows/helpers.ts";
  import { PagedFilters } from "#lib/components/workflows/paged-filters.svelte.ts";
  import { RUN_GROUPS, RUN_TONE, groupRuns, outcomeWord } from "#lib/components/workflows/run-state.ts";
  import { workflowModule } from "#lib/components/workflows/workflow-module.svelte.ts";

  const canRead = $derived($authStore.can("workflows.read"));
  const canRun = $derived($authStore.can("workflows.run"));
  const canSeeAgents = $derived($authStore.can("agent_messaging.read"));
  const narrowed = new PagedFilters({ q: "", search: "", workflow_id: "", status: "", outcome: "", agent_address_id: "", evaluation: "", cursor: "" });
  const module = workflowModule();
  const FILTERS = ["status", "outcome", "evaluation", "workflow_id", "agent_address_id"] as const;

  const list = createQuery(() => ({ queryKey: workflowRunKeys.list(narrowed.query), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.runList(narrowed.query, signal), enabled: canRead, placeholderData: keepPreviousData }));
  // A detached coordinator counts as gone after the reconnect grace, and no event says so (D-20): look once then.
  $effect(() => recheckAt(list.data?.items.map((run) => run.attention_due_at), () => list.refetch()));
  const workflows = createQuery(() => ({ queryKey: workflowKeys.list({}), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.list({}, signal), enabled: canRead }));
  const addresses = agentMessagingAddressesQuery(() => canSeeAgents);

  const refusal = $derived(sharedDenial([list]));
  const rows = $derived(groupRuns(list.data?.items ?? []));
  const nothing = $derived(list.isSuccess && !rows.length && !narrowed.active && !narrowed.values.cursor);
  /** The list never arrived: there is nothing to search either (INT-7). */
  const lost = $derived(list.isError && !list.data && !narrowed.active);
  const label = (id: string) => RUN_GROUPS.find((group) => group.id === id)!;
  const runnable = $derived((workflows.data?.items ?? []).filter((workflow) => workflow.status === "active"));

  type Option = { value: string; label: string };
  // A value the server did not list (an archived workflow, an agent that is gone) stays choosable while it is set.
  const choose = (all: string, options: Option[], value = ""): Option[] => [{ value: "", label: all }, ...options, ...(value && !options.some((option) => option.value === value) ? [{ value, label: value }] : [])];
  const selects = $derived([
    { key: "status", label: "State", name: "Run state", options: choose("All", ["pending", "running", "paused", "blocked", "evaluating", "completed"].map((value) => ({ value, label: value === "pending" ? "Not started" : value === "completed" ? "Finished" : statusLabel(value) }))) },
    { key: "outcome", label: "Outcome", name: "Run outcome", options: choose("All", ["succeeded", "partial", "failed", "canceled", "unknown"].map((value) => ({ value, label: outcomeWord(value) }))) },
    { key: "evaluation", label: "Evaluation", name: "Run evaluation", options: choose("All", [{ value: "pending", label: "Awaiting evaluation" }, { value: "final", label: "Finalized" }]) },
    { key: "workflow_id", label: "Workflow", name: "Workflow", options: choose("All", (workflows.data?.items ?? []).map((workflow) => ({ value: workflow.workflow_id, label: workflow.title })), narrowed.values.workflow_id) },
    ...(canSeeAgents || narrowed.values.agent_address_id ? [{ key: "agent_address_id", label: "Participant", name: "Participant", options: choose("All", (addresses.data?.addresses ?? []).map((address) => ({ value: address.id, label: `${address.name || address.alias || address.username} · ${engineLabel(address.engine)}` })), narrowed.values.agent_address_id) }] : []),
  ] as { key: (typeof FILTERS)[number]; label: string; name: string; options: Option[] }[]);
</script>

<PageShell title="Workflows" at="/workflows" width="wide" inlineActions toggle={module.toggle}>
  {#snippet actions()}
    {#if canRun && list.data?.enabled && runnable.length && !nothing}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>{#snippet child({ props })}<Button {...props}><Play class="h-4 w-4" aria-hidden="true" />New run<ChevronDown class="h-4 w-4 opacity-70" aria-hidden="true" /></Button>{/snippet}</DropdownMenu.Trigger>
        <DropdownMenu.Content align="end" class="max-h-96 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto">
          <DropdownMenu.Label>Run which workflow?</DropdownMenu.Label>
          {#each runnable as workflow (workflow.workflow_id)}
            <DropdownMenu.Item>{#snippet child({ props })}<a {...props} href={resolve(`workflows/definitions/${encodeURIComponent(workflow.slug)}?mode=run`)}><span class="truncate">{workflow.title}</span></a>{/snippet}</DropdownMenu.Item>
          {/each}
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}
  {/snippet}
  {#if !canRead || refusal}<StateBlock state="denied" message={refusal ? undefined : "Workflows are not available to this account"} capability={refusal?.capability ?? "workflows.read"} />
  {:else}
    <ModuleNotice {module} failed={list.isError} />
    <WorkflowTabs />
    {#if !nothing && !lost}<Toolbar bind:search={narrowed.values.q} searchPlaceholder="Search runs" count={narrowed.found(list.data)}>
      {#snippet filters()}
        <FilterMenu active={narrowed.set(...FILTERS)} onClear={() => narrowed.clear(...FILTERS)}>
          <div class="space-y-2">
            {#each selects as select (select.key)}
              <div class="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-3"><span class="text-body-sm text-muted-foreground" aria-hidden="true">{select.label}</span><SimpleSelect aria-label={select.name} bind:value={narrowed.values[select.key]} options={select.options} /></div>
            {/each}
          </div>
        </FilterMenu>
      {/snippet}
    </Toolbar>{/if}
    <ObjectList
      items={list.data ? rows : undefined} key={({ run }) => run.run_id} name={({ run }) => run.title} href={({ run }) => resolve(`workflows/runs/${run.run_id}`)}
      dot={({ state }) => state.dot} group={({ state }) => label(state.group)}
      loading={list.isPending || list.isPlaceholderData} error={list.error} onRetry={() => list.refetch()} filtered={narrowed.active} onClearFilters={() => narrowed.clear()}
      caption="Workflow runs" columns={3} nameHead="Run" nameWidth="w-[36%]"
      emptyTitle="No runs yet" emptyDescription="Choose a workflow and start its first run."
    >
      {#snippet emptyAction()}<Button variant="outline" href={resolve("workflows")}>Choose a workflow</Button>{/snippet}
      {#snippet head()}<Table.Head class="w-72">State</Table.Head><Table.Head class="max-md:hidden">Workflow</Table.Head><Table.Head class="w-36">Updated</Table.Head>{/snippet}
      {#snippet cells({ run, state })}
        <Table.Cell class="whitespace-nowrap text-body-sm {RUN_TONE[state.tone]}"><span data-testid={run.attention === "coordinator_not_connected" ? "run-coordinator-lost" : undefined}>{state.text}</span></Table.Cell>
        <Table.Cell class="max-w-0 truncate text-body-sm text-muted-foreground max-md:hidden" title={`${run.workflow_title ?? run.workflow_slug ?? "Workflow"}, version ${run.workflow_version}`}>{run.workflow_title ?? run.workflow_slug ?? "Workflow"}</Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={run.updated_at} /></Table.Cell>
      {/snippet}
      {#snippet line({ run, state })}<span class="min-w-0 {RUN_TONE[state.tone]}">{state.text}</span><span class="min-w-24 flex-1 basis-0 truncate">{run.workflow_title ?? run.workflow_slug ?? "Workflow"}</span>{/snippet}
      {#snippet time({ run })}<Timestamp value={run.updated_at} compact />{/snippet}
    </ObjectList>
    <Pager cursor={narrowed.values.cursor} next={list.data?.next_cursor} onPage={(cursor) => (narrowed.values.cursor = cursor)} />
  {/if}
</PageShell>
