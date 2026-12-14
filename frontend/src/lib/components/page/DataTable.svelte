<script lang="ts" generics="T">
  /**
   * The one list table. Owns the loading, error, no-access, empty and no-match states so
   * a page only declares its columns and its row. Wraps `ui/table`; use
   * `SortableHead` from `data-table/` inside `head` for sortable columns.
   */
  import type { Component, Snippet } from "svelte";
  import * as Table from "#lib/components/ui/table/index.ts";
  import StateBlock from "./StateBlock.svelte";
  import { accessDenied, errorText } from "#lib/api/access-denied.ts";

  type Props = {
    items: T[] | undefined;
    loading?: boolean;
    /**
     * The load failure: a message, or the query's error itself. Passing the
     * error lets a 403 render as "No access" (no Retry) instead of a failure.
     */
    error?: string | Error | null;
    onRetry?: () => void;
    /** Column headers: `<Table.Head>…</Table.Head>` cells. */
    head: Snippet;
    /** One row: `<Table.Row>…</Table.Row>`. */
    row: Snippet<[T, number]>;
    key?: (item: T) => string | number;
    /** Shown when the list is empty. */
    emptyTitle?: string;
    emptyDescription?: string;
    emptyIcon?: Component;
    emptyAction?: Snippet;
    /** True when a filter is active and removed every row. */
    filtered?: boolean;
    onClearFilters?: () => void;
    caption?: string;
    /**
     * Under 640 px each row becomes a stacked card (header hidden, cells one per line)
     * instead of a table that scrolls sideways, so the key value stays in view. The row
     * lays itself out; mark a cell `max-sm:absolute` to pin it to the card's corner.
     * `"xl"` stacks below 1280 px instead, for a table too wide for the space beside the sidebar.
     */
    reflow?: boolean | "xl";
    /** Header stays in view inside a height-capped scroll region (default). Off for tables whose rows expand in place. */
    sticky?: boolean;
    /**
     * Row groups: `items` arrive sorted by group; a header row (`th scope="colgroup"`, the
     * label and its count) starts each group. `columns` is the table's column count.
     */
    group?: (item: T) => { id: string; label: string };
    columns?: number;
  };
  let { items, loading = false, error = null, onRetry, head, row, key, emptyTitle = "Nothing here yet", emptyDescription, emptyIcon, emptyAction, filtered = false, onClearFilters, caption, reflow = false, sticky = true, group, columns = 1 }: Props = $props();
  const groupCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    if (group) for (const item of items ?? []) { const id = group(item).id; counts.set(id, (counts.get(id) ?? 0) + 1); }
    return counts;
  });
  const startsGroup = (index: number): { id: string; label: string } | null => {
    if (!group || !items) return null;
    const current = group(items[index]!);
    return index === 0 || group(items[index - 1]!).id !== current.id ? current : null;
  };

  const denial = $derived(accessDenied(error));
  const message = $derived(errorText(error));
</script>

<!-- A denial replaces the table: nothing restricted stays on screen once the server says no. -->
{#if denial}
  <StateBlock state="denied" capability={denial.capability} />
{:else if message}
  <StateBlock state="error" message={items?.length ? `Refresh failed. Showing previously loaded data. ${message}` : message} {onRetry} />
{/if}
{#if !denial && loading && !items?.length}
  <StateBlock state="loading" />
{:else if !denial && !message && (!items || items.length === 0) && filtered}
  <StateBlock state="no-match" {onClearFilters} />
{:else if !denial && !message && (!items || items.length === 0)}
  <StateBlock state="empty" message={emptyTitle} description={emptyDescription} icon={emptyIcon} action={emptyAction} />
{:else if !denial && items?.length}
  {#if loading}<p role="status" class="text-body-sm text-muted-foreground">Refreshing… Previously loaded data remains visible.</p>{/if}
  <div class="min-w-0 max-w-full rounded-md border" aria-busy={loading}>
    <Table.Root regionLabel={caption ?? emptyTitle} stickyHeader={sticky} class={reflow === "xl" ? "max-xl:[&_thead]:sr-only max-xl:[&_tbody_tr]:relative max-xl:[&_tbody_tr]:block max-xl:[&_tbody_tr]:py-2 max-xl:[&_tbody_td]:block max-xl:[&_tbody_td]:h-auto max-xl:[&_tbody_td]:border-0 max-xl:[&_tbody_td]:py-1" : reflow ? "max-sm:[&_thead]:sr-only max-sm:[&_tbody_tr]:relative max-sm:[&_tbody_tr]:block max-sm:[&_tbody_tr]:py-2 max-sm:[&_tbody_td]:block max-sm:[&_tbody_td]:h-auto max-sm:[&_tbody_td]:border-0 max-sm:[&_tbody_td]:py-1" : undefined}>
      {#if caption}<Table.Caption class="sr-only">{caption}</Table.Caption>{/if}
      <Table.Header><Table.Row>{@render head()}</Table.Row></Table.Header>
      <Table.Body>
        {#each items as item, index (key ? key(item) : index)}
          {@const start = startsGroup(index)}
          {#if start}
            <Table.Row class="bg-muted/60 hover:bg-muted/60" data-group={start.id}>
              <Table.Head colspan={columns} scope="colgroup" class="h-8 text-body-sm font-semibold text-foreground">{start.label} <span class="ml-1 font-normal tabular-nums text-muted-foreground">{groupCounts.get(start.id)}</span></Table.Head>
            </Table.Row>
          {/if}
          {@render row(item, index)}
        {/each}
      </Table.Body>
    </Table.Root>
  </div>
{/if}

