<script lang="ts">
  /** Everything that was recorded about a run, one line per event, folded until somebody asks for it. */
  import { createInfiniteQuery } from "@tanstack/svelte-query";
  import { workflowRunKeys, workflowsApi, type WorkflowEvent, type WorkflowTask } from "#lib/api/workflows.ts";
  import { MoreOptions, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import OpenRow from "./OpenRow.svelte";
  import { displayValue } from "./helpers";
  import { actorName, eventWords } from "./run-words";
  let { runId, tasks, open = $bindable(false) }: { runId: string; tasks: Pick<WorkflowTask, "task_id" | "title">[]; open?: boolean } = $props();
  const events = createInfiniteQuery(() => ({
    queryKey: workflowRunKeys.events(runId),
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => workflowsApi.events(runId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { next_cursor: string | number | null }) => (last.next_cursor == null ? undefined : String(last.next_cursor)),
  }));
  const items = $derived(events.data?.pages.flatMap((part) => part.items) ?? []);
  const titleOf = (id: string) => tasks.find((task) => task.task_id === id)?.title;
  const say = (event: WorkflowEvent) => `${actorName(event.actor)} ${eventWords(event, titleOf).text}`;
</script>

<MoreOptions label="History" bind:open summary={items[0] ? say(items[0]) : undefined}>
  {#if events.isError}<StateBlock state={items.length ? "stale" : "error"} cause={events.error} message="Could not load the history." onRetry={() => events.refetch()} />{/if}
  {#if items.length}
    <ol class="divide-y" aria-label="Events of this run">
      {#each items as event (event.id)}
        {@const note = eventWords(event, titleOf).note}
        <li>
          <OpenRow title={say(event)} light>
            {#snippet end()}<Timestamp value={event.created_at} compact />{/snippet}
            {#if note}<p class="whitespace-pre-wrap [overflow-wrap:anywhere]">{note}</p>{/if}
            <pre class="mt-2 whitespace-pre-wrap rounded-lg bg-muted p-3 font-mono text-caption [overflow-wrap:anywhere]">{event.type}
{displayValue(event.actor)}
{displayValue(event.detail)}</pre>
          </OpenRow>
        </li>
      {/each}
    </ol>
  {:else if !events.isPending && !events.isError}<p class="text-muted-foreground">Nothing recorded yet.</p>{/if}
  {#if events.hasNextPage}<Button variant="outline" size="sm" disabled={events.isFetchingNextPage} onclick={() => events.fetchNextPage()}>More events</Button>{/if}
</MoreOptions>
