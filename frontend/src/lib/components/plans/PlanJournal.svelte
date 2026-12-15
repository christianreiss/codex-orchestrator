<script lang="ts">
  /**
   * The journal, newest first: the tail the detail carries, then "Load older"
   * from the cold table. With `step` it reads only that step's lines. New lines
   * arrive through `plan.changed` (the `plan` query root) without moving focus.
   */
  import { createInfiniteQuery } from "@tanstack/svelte-query";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { plansApi, planKeys, type PlanJournalItem } from "#lib/api/plans.ts";

  type Props = { planId: string; step?: string; revision?: number };
  let { planId, step, revision }: Props = $props();
  const journal = createInfiniteQuery(() => ({
    queryKey: [...planKeys.journal(planId, step), revision ?? 0],
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => plansApi.journal(planId, pageParam, step),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { next_cursor: string | null }) => last.next_cursor ?? undefined,
  }));
  const items = $derived<PlanJournalItem[]>(journal.data?.pages.flatMap((page) => page.items) ?? []);
  const WHO: Record<string, string> = { admin: "Console", agent: "Agent", system: "System", external: "External" };
</script>

{#if journal.isPending}
  <StateBlock state="loading" message="Loading the journal" rows={3} />
{:else if journal.isError}
  <StateBlock state="error" cause={journal.error} message={`Could not load the journal: ${journal.error.message}`} onRetry={() => void journal.refetch()} />
{:else if !items.length}
  <p class="text-body-sm text-muted-foreground">Nothing recorded yet.</p>
{:else}
  <ol class="space-y-1 text-body-sm" aria-label={step ? `Journal of ${step}` : "Journal"}>
    {#each items as item (item.seq)}
      <li class="flex flex-wrap gap-x-2">
        <Timestamp value={item.at} class="shrink-0 text-muted-foreground" />
        <span class="text-muted-foreground">{WHO[item.actor?.kind ?? ""] ?? item.kind}{item.step_key && !step ? ` · ${item.step_key}` : ""}</span>
        <span class="min-w-0 [overflow-wrap:anywhere]">{item.text}</span>
      </li>
    {/each}
  </ol>
  {#if journal.hasNextPage}
    <Button class="mt-2" variant="outline" size="sm" disabled={journal.isFetchingNextPage} onclick={() => void journal.fetchNextPage()}>{journal.isFetchingNextPage ? "Loading…" : "Load older"}</Button>
  {/if}
{/if}
