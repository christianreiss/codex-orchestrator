<script lang="ts" generics="T">
  /**
   * The one list table. Owns the loading, error, no-access, empty and no-match states so
   * a page only declares its columns and its row. Wraps `ui/table`; use
   * `SortableHead` from `data-table/` inside `head` for sortable columns.
   */
  import type { Snippet } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import * as Table from "#lib/components/ui/table/index.ts";
  import StateBlock from "./StateBlock.svelte";
  import { accessDenied, errorText } from "#lib/api/access-denied.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    items: T[] | undefined;
    loading?: boolean;
    /**
     * The load failure: a sentence, or the query's error itself, which the table puts into words with its
     * `caption`. Passing the error lets a 403 render as "No access" (no Retry) instead of a failure.
     */
    error?: string | Error | null;
    onRetry?: () => void;
    /** Column headers: `<Table.Head>…</Table.Head>` cells. */
    head: Snippet;
    /** One row: `<Table.Row>…</Table.Row>`. */
    row: Snippet<[T, number]>;
    /**
     * The same item on a phone: its name and one or two lines of facts. Below 640 px a list with the
     * same groups takes the table's place. The name opens the item and covers the whole row
     * (`after:absolute after:inset-0`). Without this snippet the cells stack (`reflow`) or scroll.
     */
    phone?: Snippet<[T, number]>;
    key?: (item: T) => string | number;
    /** Shown when the list is empty. */
    emptyTitle?: string;
    emptyDescription?: string;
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
    /** Column names stay in view under the page's header (default, from xl). Off for tables whose rows expand in place. */
    sticky?: boolean;
    /**
     * Row groups: `items` arrive sorted by group; a header row (`th scope="colgroup"`, the
     * label and its count) starts each group that has a label. `columns` is the table's column count.
     */
    group?: (item: T) => { id: string; label: string };
    columns?: number;
  };
  let { items, loading = false, error = null, onRetry, head, row, phone, key, emptyTitle = "Nothing here yet", emptyDescription, emptyAction, filtered = false, onClearFilters, caption, reflow = false, sticky = true, group, columns = 1 }: Props = $props();
  type Part = { id: string; label: string; from: number; items: T[] };
  const parts = $derived.by(() => {
    const out: Part[] = [];
    for (const [index, item] of (items ?? []).entries()) {
      const now = group?.(item) ?? { id: "all", label: "" };
      if (out.at(-1)?.id !== now.id) out.push({ ...now, from: index, items: [] });
      out.at(-1)!.items.push(item);
    }
    return out;
  });
  const narrow = new MediaQuery("max-width: 639px");
  const stacked = $derived(!!phone && narrow.current);
  const starts = $derived(new Map(parts.filter((part) => part.label).map((part) => [part.from, part])));

  const denial = $derived(accessDenied(error));
  /** A query's own error gets the list's name; a prepared sentence stays as it is. */
  const message = $derived(typeof error === "string" || !error ? errorText(error)
    : `Could not ${items?.length ? "refresh" : "load"} ${caption ? caption.charAt(0).toLowerCase() + caption.slice(1) : "this list"}: ${errorText(error)}`);
</script>

<!-- A denial replaces the table: nothing restricted stays on screen once the server says no. -->
{#if denial}
  <StateBlock state="denied" capability={denial.capability} />
{:else if message}
  <StateBlock state={items?.length ? "stale" : "error"} {message} {onRetry} />
{/if}
{#if !denial && loading && !items?.length}
  <!-- The room of the head and of the first group's row is there from the start, so the first row does not move. -->
  <div>
    {#if !stacked}<div class="h-9" aria-hidden="true"></div>{/if}
    {#if group}<div class="h-8" aria-hidden="true"></div>{/if}
    <StateBlock state="loading" rows={6} tail={false} />
  </div>
{:else if !denial && !message && (!items || items.length === 0) && filtered}
  <StateBlock state="no-match" {onClearFilters} />
{:else if !denial && !message && (!items || items.length === 0)}
  <StateBlock state="empty" message={emptyTitle} description={emptyDescription} action={emptyAction} />
{:else if !denial && items?.length}
  {#if loading}<p role="status" class="sr-only">Refreshing… Previously loaded data remains visible.</p>{/if}
  {#if stacked}
    <div class={cn("-mx-3 min-w-0 text-body transition-opacity", loading && "opacity-60")} aria-busy={loading}>
      {#each parts as part (part.from)}
        {#if part.label}<h2 class="rounded-md bg-muted px-3 py-1.5 text-body-sm font-semibold" data-group={part.id}>{part.label} <span class="ml-1 font-normal tabular-nums text-muted-foreground">{part.items.length}</span></h2>{/if}
        <ul class="divide-y" aria-label={part.label || caption}>
          {#each part.items as item, index (key ? key(item) : index)}
            <li class="relative px-3 py-3">{@render phone?.(item, part.from + index)}</li>
          {/each}
        </ul>
      {/each}
    </div>
  {:else}
    <!-- The text of the first column lines up with the page's edge; rows get their hover area beyond it. -->
    <div class={cn("-mx-3 min-w-0 transition-opacity", loading && "opacity-60")} aria-busy={loading}>
      <Table.Root regionLabel={caption ?? emptyTitle} stickyHeader={sticky} class={reflow === "xl" ? "max-xl:[&_thead]:sr-only max-xl:[&_tbody_tr]:relative max-xl:[&_tbody_tr]:block max-xl:[&_tbody_tr]:py-2 max-xl:[&_tbody_td]:block max-xl:[&_tbody_td]:h-auto max-xl:[&_tbody_td]:border-0 max-xl:[&_tbody_td]:py-1" : reflow ? "max-sm:[&_thead]:sr-only max-sm:[&_tbody_tr]:relative max-sm:[&_tbody_tr]:block max-sm:[&_tbody_tr]:py-2 max-sm:[&_tbody_td]:block max-sm:[&_tbody_td]:h-auto max-sm:[&_tbody_td]:border-0 max-sm:[&_tbody_td]:py-1" : undefined}>
        {#if caption}<Table.Caption class="sr-only">{caption}</Table.Caption>{/if}
        <Table.Header><Table.Row>{@render head()}</Table.Row></Table.Header>
        <Table.Body>
          {#each items as item, index (key ? key(item) : index)}
            {@const start = starts.get(index)}
            {#if start}
              <Table.Row class="border-b-0 bg-muted hover:bg-muted" data-group={start.id}>
                <Table.Head colspan={columns} scope="colgroup" class="h-8 text-body-sm font-semibold text-foreground shadow-none">{start.label} <span class="ml-1 font-normal tabular-nums text-muted-foreground">{start.items.length}</span></Table.Head>
              </Table.Row>
            {/if}
            {@render row(item, index)}
          {/each}
        </Table.Body>
      </Table.Root>
    </div>
  {/if}
{/if}

