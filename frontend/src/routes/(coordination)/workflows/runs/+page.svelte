<script lang="ts">
  import { createQuery, keepPreviousData } from "@tanstack/svelte-query";
  import { untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { workflowsApi, workflowRunKeys, workflowKeys } from "#lib/api/workflows.ts";
  import { agentMessagingAddressesQuery } from "#lib/api/agentMessaging.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";
  import { PageShell, Toolbar, DataTable, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import WorkflowStatus from "#lib/components/workflows/WorkflowStatus.svelte";
  import WorkflowAvailability from "#lib/components/workflows/WorkflowAvailability.svelte";
  import { statusLabel, evaluationLabel, canceledBeforeExecution, recheckAt } from "#lib/components/workflows/helpers.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  const canRead = $derived($authStore.can("workflows.read")), canSeeAgents = $derived($authStore.can("agent_messaging.read"));
  // `cursor` rides along in the URL so Back from a run restores the page; any other filter resets it.
  const filterState = new UrlFilters({ search: "", workflow_id: "", status: "", outcome: "", agent_address_id: "", evaluation: "", cursor: "" });
  const criteria = $derived(JSON.stringify({ ...filterState.values, cursor: "" }));
  let seen = untrack(() => criteria);
  $effect(() => { const now = criteria; if (now !== seen) { seen = now; filterState.values.cursor = ""; } });
  const filterValues = $derived({ ...filterState.values });
  const list = createQuery(() => ({ queryKey: workflowRunKeys.list(filterValues), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.runList(filterValues, signal), enabled: canRead, placeholderData: keepPreviousData }));
  // A detached coordinator counts as gone after the reconnect grace, and no event says so (D-20): look once then.
  $effect(() => recheckAt(list.data?.items.map((r) => r.attention_due_at), () => list.refetch()));
  const workflows = createQuery(() => ({ queryKey: workflowKeys.list({}), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.list({}, signal), enabled: canRead }));
  const addresses = agentMessagingAddressesQuery(() => canSeeAgents);
  const statuses = ["pending", "running", "paused", "blocked", "evaluating", "completed"];
  const outcomes = ["succeeded", "partial", "failed", "canceled", "unknown"];
  const choose = (all: string, items: { value: string; label: string }[]) => [{ value: "", label: all }, ...items];
  const workflowOptions = $derived(choose("All workflows", (workflows.data?.items ?? []).map((w) => ({ value: w.workflow_id, label: w.title }))));
  const agentOptions = $derived(choose("All participants", (addresses.data?.addresses ?? []).map((a) => ({ value: a.id, label: `${a.name || a.alias || a.username} · ${engineLabel(a.engine)}` }))));
  const only = (value: string, options: { value: string; label: string }[]) => (value && !options.some((o) => o.value === value) ? [...options, { value, label: value }] : options);
</script>
<PageShell title="Workflow runs" description="Runs whose coordinator is not connected come first, then the newest." width="wide">
  {#snippet actions()}<Button href={resolve("workflows")} variant="outline">Workflow catalog</Button>{/snippet}
  {#if !canRead}<StateBlock state="denied" message="Workflow access required" capability="workflows.read" />{:else}
    <WorkflowAvailability />
    {#if list.data?.enabled === false}<p class="rounded-md border bg-muted p-3 text-body-sm">Workflows are disabled. Existing runs may finish and be evaluated; their reports remain available.</p>{/if}
    <Toolbar bind:search={filterState.values.search} searchPlaceholder="Find runs" count={list.data ? `${list.data.items.length} on this page` : undefined} filtersActive={filterState.active} onClearFilters={() => filterState.clear()}>
      {#snippet filters()}
        <SimpleSelect aria-label="Run status" bind:value={filterState.values.status} options={choose("All statuses", statuses.map((s) => ({ value: s, label: statusLabel(s) })))} />
        <SimpleSelect aria-label="Run outcome" bind:value={filterState.values.outcome} options={choose("All outcomes", outcomes.map((s) => ({ value: s, label: statusLabel(s) })))} />
        <SimpleSelect aria-label="Run evaluation" bind:value={filterState.values.evaluation} options={choose("All evaluations", [{ value: "pending", label: "Awaiting evaluation" }, { value: "final", label: "Finalized" }])} />
        <SimpleSelect aria-label="Workflow" bind:value={filterState.values.workflow_id} options={only(filterState.values.workflow_id, workflowOptions)} />
        {#if canSeeAgents || filterState.values.agent_address_id}<SimpleSelect aria-label="Participant" bind:value={filterState.values.agent_address_id} options={only(filterState.values.agent_address_id, agentOptions)} />{/if}
      {/snippet}
    </Toolbar>
    <DataTable items={list.data?.items} loading={list.isFetching} error={list.error} onRetry={() => list.refetch()} caption="Workflow runs" emptyTitle="No runs prepared" emptyDescription="Choose a workflow to prepare its first run." filtered={filterState.active} onClearFilters={() => filterState.clear()}>
      {#snippet head()}<Table.Head>Run</Table.Head><Table.Head>Progress</Table.Head><Table.Head>Outcome</Table.Head><Table.Head>Evaluation</Table.Head><Table.Head>Updated</Table.Head>{/snippet}
      {#snippet row(run)}<Table.Row><Table.Cell><a class="font-medium underline underline-offset-4" href={resolve(`workflows/runs/${run.run_id}`)}>{run.title}</a><p class="mt-1 text-body-sm text-muted-foreground">{run.workflow_title ?? run.workflow_slug ?? "Workflow"} · v{run.workflow_version}</p></Table.Cell><Table.Cell><WorkflowStatus value={run.status} />{#if run.attention === "coordinator_not_connected"}<p class="mt-1 inline-flex items-center gap-1 text-body-sm font-medium text-warning" data-testid="run-coordinator-lost"><WarningIcon class="h-3.5 w-3.5" aria-hidden="true" />Coordinator not connected</p>{/if}{#if run.status === "pending" && run.preparation}<p class="mt-1 text-body-sm text-muted-foreground">{run.preparation.phase === "clarifying" ? "Questions to clarify" : run.preparation.phase === "awaiting_confirmation" ? "Awaiting confirmation" : "Ready to execute"}</p>{/if}</Table.Cell><Table.Cell>{#if run.outcome}<WorkflowStatus value={run.outcome} />{:else}<span class="text-body-sm text-muted-foreground">Work not finished</span>{/if}</Table.Cell><Table.Cell>{evaluationLabel(run.evaluation, run.status, canceledBeforeExecution(run))}</Table.Cell><Table.Cell><Timestamp value={run.updated_at} /></Table.Cell></Table.Row>{/snippet}
    </DataTable>
    <div class="flex gap-2">{#if filterState.values.cursor}<Button variant="outline" onclick={() => (filterState.values.cursor = "")}>First page</Button>{/if}{#if list.data?.next_cursor != null}<Button variant="outline" onclick={() => (filterState.values.cursor = String(list.data!.next_cursor))}>Next page</Button>{/if}</div>
  {/if}
</PageShell>
