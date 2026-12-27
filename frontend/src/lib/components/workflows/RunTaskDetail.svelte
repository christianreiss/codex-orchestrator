<script lang="ts">
  /** What one task left behind: the sources it had to read, its result, values and evidence, attempt by attempt. */
  import { createInfiniteQuery } from "@tanstack/svelte-query";
  import { workflowsApi, workflowRunKeys, type WorkflowAttempt } from "#lib/api/workflows.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { LONE_LINK, displayValue, formatDuration, safeWorkflowUrl, statusLabel } from "./helpers";
  import ValueFacts from "./ValueFacts.svelte";
  import WorkflowMarkdown from "./WorkflowMarkdown.svelte";
  let { runId, taskId }: { runId: string; taskId: string } = $props();

  const detail = createInfiniteQuery(() => ({
    queryKey: workflowRunKeys.task(runId, taskId),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => workflowsApi.task(runId, taskId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { next_cursor: string | number | null }) => (last.next_cursor == null ? undefined : String(last.next_cursor)),
  }));
  const task = $derived(detail.data?.pages[0]?.task);
  const knowledge = $derived(detail.data?.pages[0]?.knowledge);
  const attempts = $derived(detail.data?.pages.flatMap((part) => part.attempts) ?? []);
  const filled = (values: Record<string, unknown> | undefined): values is Record<string, unknown> => !!values && Object.keys(values).length > 0;
  const took = (attempt: WorkflowAttempt) => (attempt.started_at && attempt.ended_at ? formatDuration((Date.parse(attempt.ended_at) - Date.parse(attempt.started_at)) / 1000) : "");
</script>

{#if detail.isPending}<StateBlock state="loading" rows={2} />{/if}
{#if detail.isError}<StateBlock state={detail.data ? "stale" : "error"} cause={detail.error} message="Could not load what this task left behind." onRetry={() => detail.refetch()} />{/if}
{#if knowledge?.checks.length}
  <section aria-label="Required source checks">
    <h3 class="section-label">To read before it starts</h3>
    <ul class="divide-y">
      {#each knowledge.checks as check (check.knowledge_id)}
        <li class="py-2">
          <p><span class="font-medium">{check.title}</span> · <span class={check.blocker ? "font-medium text-warning" : "text-muted-foreground"}>{check.blocker ? statusLabel(check.blocker) : "Read, and it fits"}</span></p>
          <p class="text-body-sm text-muted-foreground">Must fit: {check.applicability}</p>
          {#if check.receipt}
            <p class="text-body-sm">{check.receipt.source.applicability_reason}</p>
            <p class="break-all text-caption text-muted-foreground">Read <Timestamp value={check.receipt.source.read_at} /> · {check.receipt.source.digest ? `Digest ${check.receipt.source.digest}` : check.receipt.source.revision ? `Revision ${check.receipt.source.revision}` : "No fingerprint of the source"}</p>
          {/if}
          <p class="break-all text-caption text-muted-foreground">{check.uri}</p>
        </li>
      {/each}
    </ul>
    <p class="text-caption text-muted-foreground">{#if knowledge.subject}Stated by {String(knowledge.subject.name ?? knowledge.subject.address_id)}, {knowledge.role === "claim_owner" ? "who does the task" : "the coordinator"} (session binding {String(knowledge.subject.binding_generation)}). The server did not check the content.{:else}No agent is on this task yet. Each one has to read them itself.{/if}</p>
  </section>
{/if}
{#if task?.summary}<WorkflowMarkdown text={task.summary} />{/if}
{#if filled(task?.outputs)}<ValueFacts values={task.outputs} label="Task outputs" />{/if}
{#if attempts.length}
  <ol class="space-y-4" aria-label="Attempts">
    {#each attempts as attempt (attempt.attempt_no)}
      <li class="min-w-0 space-y-2">
        <p class="fact-line text-body-sm text-muted-foreground">
          <span class="font-medium text-foreground">Attempt {attempt.attempt_no}</span>
          {#if attempt.status !== "succeeded" && attempt.status !== "running"}<span class="font-medium text-destructive">{statusLabel(attempt.status)}</span>{/if}
          <span class="min-w-0 break-words">{attempt.execution_host ?? "host not recorded"}</span>
          <span><Timestamp value={attempt.started_at} fallback="start not recorded" />{#if took(attempt)}, took {took(attempt)}{:else if attempt.started_at}, not ended{/if}</span>
        </p>
        {#if attempt.summary && attempt.summary !== task?.summary}<WorkflowMarkdown text={attempt.summary} />{/if}
        {#if attempt.error}<pre class="whitespace-pre-wrap rounded-lg bg-destructive-muted px-3 py-2 text-body-sm text-destructive-muted-foreground [overflow-wrap:anywhere]">{displayValue(attempt.error)}</pre>{/if}
        {#if filled(attempt.outputs)}<ValueFacts values={attempt.outputs} label={`Attempt ${attempt.attempt_no} outputs`} />{/if}
        {#if attempt.evidence?.length}
          <ul class="space-y-2" aria-label="Evidence">
            {#each attempt.evidence as item (item.id)}
              {@const url = safeWorkflowUrl(item.uri)}
              <li>
                {#if url}<a class={LONE_LINK} href={url} target="_blank" rel="noopener noreferrer">{item.description}</a>{:else}<span class="font-medium">{item.description}</span>{#if item.uri}{" "}<code class="break-all text-body-sm">{item.uri}</code>{/if}{/if}
                <span class="block text-caption text-muted-foreground">{item.type ? statusLabel(item.type) : "Evidence"} from {item.execution_host ?? "an unnamed host"}{#if item.time}, <Timestamp value={item.time} />{/if}{#if item.expires_at}, link expires <Timestamp value={item.expires_at} />{/if}</span>
                {#if item.hash}<span class="block break-all font-mono text-caption text-muted-foreground">{item.hash}</span>{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </li>
    {/each}
  </ol>
{/if}
{#if detail.hasNextPage}<Button variant="outline" size="sm" disabled={detail.isFetchingNextPage} onclick={() => detail.fetchNextPage()}>More attempts</Button>{/if}
