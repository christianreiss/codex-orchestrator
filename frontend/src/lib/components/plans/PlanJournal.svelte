<script lang="ts">
  /** What happened, newest first: of the whole plan, or with `step` of one step. New lines arrive with the plan and never move the focus. */
  import { createInfiniteQuery, keepPreviousData } from "@tanstack/svelte-query";
  import { plansApi, planKeys } from "#lib/api/plans.ts";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";

  /** `journalSeq`: the newest line the plan knows of; a new one reads the journal again. */
  let { planId, step, journalSeq }: { planId: string; step?: string; journalSeq: number } = $props();
  const journal = createInfiniteQuery(() => ({
    queryKey: [...planKeys.journal(planId, step), journalSeq],
    queryFn: ({ pageParam }: { pageParam: string | undefined }) => plansApi.journal(planId, pageParam, step),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { next_cursor: string | null }) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
  }));
  const items = $derived(journal.data?.pages.flatMap((page) => page.items) ?? []);
  const WHO: Record<string, string> = { admin: "Console", agent: "Agent", system: "Server", external: "External" };
</script>

{#if journal.isPending}
  <StateBlock state="loading" message="Loading the journal" rows={3} />
{:else if journal.isError && !items.length}
  <StateBlock state="error" cause={journal.error} message={`Could not load the journal: ${journal.error.message}`} onRetry={() => void journal.refetch()} />
{:else if !items.length}
  <p class="text-body text-muted-foreground">Nothing recorded yet.</p>
{:else}
  <ol class="divide-y text-body" aria-label={step ? `Journal of ${step}` : "Journal"}>
    {#each items as item (item.seq)}
      <li class="flex items-baseline gap-x-4 py-1.5">
        <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.text}{#if !step && item.step_key && !item.text.includes(item.step_key)}<span class="ml-3 font-mono text-caption text-muted-foreground">{item.step_key}</span>{/if}{#if item.actor}<span class="ml-3 text-body-sm text-muted-foreground">{item.actor.display ?? WHO[item.actor.kind ?? ""] ?? item.actor.kind}</span>{/if}</span>
        <Timestamp value={item.at} compact class="shrink-0 text-body-sm text-muted-foreground" />
      </li>
    {/each}
  </ol>
  {#if journal.hasNextPage}<Button class="mt-2" variant="outline" size="sm" disabled={journal.isFetchingNextPage} onclick={() => void journal.fetchNextPage()}>{journal.isFetchingNextPage ? "Loading…" : "Older entries"}</Button>{/if}
{/if}
