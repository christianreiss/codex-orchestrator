<script lang="ts">
  /** One source an agent reads for its work: where it is and what to look for, or the notes themselves. */
  import type { WorkflowDocument } from "#lib/api/workflows.ts";
  import { LONE_LINK, safeWorkflowUrl } from "./helpers";
  import WorkflowMarkdown from "./WorkflowMarkdown.svelte";
  let { source }: { source: WorkflowDocument["knowledge"][number] } = $props();
  const url = $derived(safeWorkflowUrl(source.reference?.uri));
</script>

<div class="space-y-1">
  <p class="font-medium">{source.title}</p>
  {#if source.reference}
    {#if url}<a class="{LONE_LINK} break-all" href={url} rel="noopener noreferrer" target="_blank">{source.reference.uri}</a>{:else}<code class="break-all text-body-sm">{source.reference.uri}</code>{/if}
    {#if source.reference.read_hint}<p class="text-muted-foreground">{source.reference.read_hint}</p>{/if}
  {:else}<WorkflowMarkdown text={source.inline ?? ""} />{/if}
  {#if source.required_check}<p class="text-body-sm text-muted-foreground">Must be read before the task starts, and must fit: {source.required_check.applicability}</p>{/if}
</div>
