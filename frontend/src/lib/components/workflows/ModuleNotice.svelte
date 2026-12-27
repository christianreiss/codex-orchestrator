<script lang="ts">
  /** What keeps new runs from starting, above the list: the module's switch, or messaging it depends on. */
  import { Notice, SaveState, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import WorkflowAvailability from "./WorkflowAvailability.svelte";
  import type { workflowModule } from "./workflow-module.svelte.ts";
  /** `alone`: there is nothing else to show below, so the switched-off module is the page's state. `failed`: the list did not load either, and says so. */
  let { module, alone = false, failed = false }: { module: ReturnType<typeof workflowModule>; alone?: boolean; failed?: boolean } = $props();
</script>

{#if module.state.isError && !failed}<StateBlock state="error" cause={module.state.error} message="Could not load whether workflows are switched on." onRetry={() => module.state.refetch()} />{/if}
{#if module.change.error}<SaveState error={module.change.error} />{/if}
<WorkflowAvailability errors={false} />
{#snippet turnOn()}{#if module.canManage}<Button variant="outline" size="sm" disabled={module.change.isPending} onclick={() => module.change.mutate(true)}>Turn workflows on</Button>{/if}{/snippet}
{#if module.off && alone}<StateBlock state="disabled" message="Workflows are switched off" description="No new run can start." action={turnOn} />
{:else if module.off}<Notice title="Workflows are switched off" description="No new run can start. Runs under way can finish." action={turnOn} />{/if}
