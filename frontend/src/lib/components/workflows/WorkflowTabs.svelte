<script lang="ts">
  /** The two kinds of things on the Workflows page, reusable goals and their runs, with how many runs wait for the operator. */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { workflowRunKeys, workflowsApi } from "#lib/api/workflows.ts";
  import TabNav from "#lib/components/layout/TabNav.svelte";
  import { groupRuns } from "./run-state";

  const runs = createQuery(() => ({ queryKey: workflowRunKeys.list({}), queryFn: ({ signal }: { signal: AbortSignal }) => workflowsApi.runList({}, signal) }));
  const waiting = $derived(groupRuns(runs.data?.items ?? []).filter(({ state }) => state.group === "waiting").length);
  const items = $derived([
    { href: resolve("workflows"), label: "Workflows" },
    { href: resolve("workflows/runs"), label: "Runs", ...(waiting ? { badge: waiting, badgeVariant: "attention" as const, badgeLabel: waiting === 1 ? "1 run needs you" : `${waiting} runs need you` } : {}) },
  ]);
</script>

<TabNav {items} aria-label="Workflow sections" />
