<script lang="ts">
  /** Why agents cannot start or continue a run on this server right now, with the way to change it. */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { workflowsApi, workflowKeys } from "#lib/api/workflows.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { Notice, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  let { errors = true }: { errors?: boolean } = $props();
  const availability = createQuery(() => ({ queryKey: workflowKeys.state, queryFn: workflowsApi.state, enabled: $authStore.can("workflows.read") }));
</script>

{#if availability.data?.unavailable_reason}
  <Notice tone="warning" title="Agents cannot run workflows" description={availability.data.unavailable_reason} testId="workflow-unavailable">
    {#snippet action()}{#if $authStore.can("agent_messaging.read")}<Button variant="outline" size="sm" href={resolve("agent-messaging#service-state")}>Messaging options</Button>{/if}{/snippet}
  </Notice>
{/if}
{#if errors && availability.isError}<StateBlock state="error" cause={availability.error} message="Could not check whether runs can start." onRetry={() => availability.refetch()} />{/if}
