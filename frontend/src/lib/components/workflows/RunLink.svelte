<script lang="ts">
  /** One run in a short list beside its workflow: its name, how it went and when. */
  import { resolve } from "$app/paths";
  import type { WorkflowRun } from "#lib/api/workflows.ts";
  import { ListRow, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import { RUN_TONE, runState } from "./run-state";
  let { run }: { run: WorkflowRun } = $props();
  const state = $derived(runState(run));
</script>

<ListRow title={run.title} href={resolve(`workflows/runs/${run.run_id}`)} class="min-h-0 items-baseline py-2">
  {#snippet metaContent()}<span class="fact-line"><span class={RUN_TONE[state.tone]}>{#if state.dot}<StatusDot state={state.dot} class="mr-2" />{/if}{state.text}</span><span><Timestamp value={run.finished_at ?? run.updated_at} compact /></span></span>{/snippet}
</ListRow>
