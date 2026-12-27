<script lang="ts">
  /** A new workflow, empty or as a copy (`?from=slug`). */
  import { createQuery } from "@tanstack/svelte-query";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { authStore } from "#lib/stores/auth.ts";
  import { workflowKeys, workflowsApi } from "#lib/api/workflows.ts";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import WorkflowEditor from "#lib/components/workflows/WorkflowEditor.svelte";
  const canManage = $derived($authStore.can("workflows.read") && $authStore.can("workflows.manage"));
  const from = $derived(page.url.searchParams.get("from") ?? "");
  const source = createQuery(() => ({ queryKey: workflowKeys.definition(from), queryFn: () => workflowsApi.get(from), enabled: canManage && !!from }));
</script>

{#if canManage && (!from || source.data)}
  {#key from}<WorkflowEditor definition={source.data} asNew onCancel={() => goto(resolve(from ? `workflows/definitions/${encodeURIComponent(from)}` : "workflows"))} />{/key}
{:else}
  <PageShell title="New workflow" width="narrow">
    {#if !canManage}<StateBlock state="denied" message="Your account can read workflows, not create them" capability="workflows.manage" />
    {:else if source.isError}<StateBlock state="error" cause={source.error} message="Could not load the workflow to copy." onRetry={() => source.refetch()} />
    {:else}<StateBlock state="loading" message="Loading the workflow to copy" rows={6} />{/if}
  </PageShell>
{/if}
