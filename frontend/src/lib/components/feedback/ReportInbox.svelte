<script lang="ts">
  /** A list of reports: title first, then its kind and age in quiet words, and at the right where it stands. */
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { ListRow, RowList, StateBlock, StatusDot } from "#lib/components/page/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { sentence, type ReportRow } from "./report-model";

  type Props = {
    items: ReportRow[] | undefined;
    loading?: boolean;
    error?: string | Error | null;
    onRetry?: () => void;
    selectedId: string;
    onSelect: (id: string) => void;
    /** True when a filter is active, so an empty list reads as "no matches". */
    filtered?: boolean;
    onClearFilters?: () => void;
    /** Set when the list is the default view (the reports still to handle) and nothing else narrows it: an empty list is good news. */
    nothingOpen?: boolean;
    /** How many reports somebody works on: they are not in the default view, and not handled either. */
    inProgress?: number;
    onShowAll?: () => void;
    emptyTitle?: string;
    emptyDescription?: string;
    footer?: Snippet;
  };
  let { items, loading = false, error = null, onRetry, selectedId, onSelect, filtered = false, onClearFilters, nothingOpen = false, inProgress = 0, onShowAll, emptyTitle = "No reports yet", emptyDescription, footer }: Props = $props();
  const phone = new MediaQuery("max-width: 639px");
  const message = $derived(error instanceof Error ? `Could not ${items?.length ? "refresh" : "load"} the reports: ${error.message}` : error);
</script>

{#snippet showAll()}<Button variant="outline" onclick={onShowAll}>Show all reports</Button>{/snippet}

<section aria-label="Reports" class="min-w-0" aria-busy={loading}>
  {#if message}<StateBlock state={items?.length ? "stale" : "error"} {message} cause={error} {onRetry} />{/if}
  {#if loading && !items?.length}
    <StateBlock state="loading" message="Loading reports" rows={6} />
  {:else if !items?.length && !message}
    {#if nothingOpen}<StateBlock state="empty" message="Nothing open" description={inProgress ? `${inProgress} ${inProgress === 1 ? "report is" : "reports are"} being worked on.` : "Every report has been handled."} action={onShowAll ? showAll : undefined} />
    {:else if filtered}<StateBlock state="no-match" message="No reports match" {onClearFilters} />
    {:else}<StateBlock state="empty" message={emptyTitle} description={emptyDescription} />{/if}
  {:else if items?.length}
    <RowList label="Reports">
      {#each items as row (row.id)}
        <ListRow title={row.title} onclick={() => onSelect(row.id)} selected={selectedId === row.id} trailing={row.state && !phone.current ? standing : undefined}>
          {#snippet metaContent()}
            <span class="fact-line">
              {#if row.state && phone.current}{@render standing()}{/if}
              {#each row.facts as fact (fact.label)}<span class={cn("whitespace-nowrap", fact.strong && "font-medium text-foreground")}>{sentence(fact.label)}</span>{/each}
              {#if row.meta}<span class="[overflow-wrap:anywhere]">{row.meta}</span>{/if}
              {#if row.created !== undefined}<span class="whitespace-nowrap"><Timestamp value={row.created} /></span>{/if}
              {#if row.note}<span class="[overflow-wrap:anywhere]">{row.note}</span>{/if}
            </span>
          {/snippet}
        </ListRow>
        {#snippet standing()}<span class={cn("inline-flex items-center gap-2 whitespace-nowrap", row.state?.dot === "attention" && "font-medium text-warning")}>{#if row.state?.dot}<StatusDot state={row.state.dot} />{/if}{row.state?.label}</span>{/snippet}
      {/each}
    </RowList>
  {/if}
  {@render footer?.()}
</section>
