<script lang="ts" generics="T">
  /** A list of the Messaging page: a table on a wide screen, one block per row on a phone. The whole row opens its detail. */
  import type { ComponentProps, Snippet } from "svelte";
  import { DataTable, StatusDot } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";

  type Props = {
    items: T[] | undefined;
    key: (item: T) => string;
    /** Names the list for a screen reader; the tab above says it to everybody else. */
    title: string;
    /** The column names; the first is the name's. */
    heads: readonly string[];
    /** Width classes of the first columns. */
    widths?: readonly string[];
    /** The full name, for a cut one. */
    label: (item: T) => string;
    /** The name as it is drawn, inside the row's button. */
    name: Snippet<[T]>;
    /** One quiet line after the name, on a wide screen. */
    about?: (item: T) => string | null;
    /** The state before the name; left out when the rows of this list have none. */
    dot?: (item: T) => ComponentProps<typeof StatusDot>["state"] | null;
    /** One `Table.Cell` per further column. */
    cells: Snippet<[T]>;
    /** What stands below the name on a phone; several facts in a `fact-line`. */
    facts: Snippet<[T]>;
    group?: (item: T) => { id: string; label: string };
    onOpen: (item: T) => void;
    loading: boolean;
    error: Error | null;
    onRetry: () => void;
    filtered: boolean;
    onClear: () => void;
    empty: readonly [title: string, description: string];
    emptyAction?: Snippet;
  };
  let { items, key, title, heads, widths = ["w-[36%]"], label, name, about, dot, cells, facts, group, onOpen, loading, error, onRetry, filtered, onClear, empty, emptyAction }: Props = $props();
  /** Without a single mark the names stand under their column's head. */
  const marked = $derived(!!items?.some((item) => dot?.(item)));
</script>

{#snippet button(item: T, cover: boolean)}
  {@const mark = dot?.(item)}
  <span class="flex min-w-0 items-start gap-2.5">
    {#if marked}<span class="inline-flex h-lh w-2 shrink-0 items-center">{#if mark}<StatusDot state={mark} />{/if}</span>{/if}
    <button type="button" title={label(item)} class={["min-w-0 self-baseline rounded-sm text-left font-medium outline-hidden", cover ? "min-h-6 after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" : "max-w-full focus-visible:ring-2 focus-visible:ring-ring"]} onclick={() => onOpen(item)}>{@render name(item)}</button>
    {#if !cover && about?.(item)}<span class="min-w-0 shrink-[99] self-baseline truncate text-body-sm text-muted-foreground" title={about(item)}>{about(item)}</span>{/if}
  </span>
{/snippet}

<DataTable {items} {loading} {error} {onRetry} {key} {filtered} onClearFilters={onClear} emptyTitle={empty[0]} emptyDescription={empty[1]} {emptyAction} caption={title} {group} columns={heads.length}>
  {#snippet head()}{#each heads as head, index (head)}<Table.Head class={widths[index]}>{head}</Table.Head>{/each}{/snippet}
  {#snippet row(item: T)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("a,button")) onOpen(item); }}>
      <Table.Cell class="max-w-0">{@render button(item, false)}</Table.Cell>
      {@render cells(item)}
    </Table.Row>
  {/snippet}
  {#snippet phone(item: T)}
    {@render button(item, true)}
    <div class={["mt-0.5 space-y-1 text-body-sm text-muted-foreground", marked && "pl-[1.125rem]"]}>{@render facts(item)}</div>
  {/snippet}
</DataTable>
