<script lang="ts" generics="T">
  /**
   * The list of Workflows, Runs and Plans: a table on a wide screen, one row per object on a phone, both
   * from the same parts. The name carries the mark of a state that stands out, the whole row opens the
   * object, and what can be done with it waits in the row until the pointer or the focus is there.
   */
  import type { ComponentProps, Snippet } from "svelte";
  import { goto } from "$app/navigation";
  import { DataTable, StatusDot } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";

  type Shared = Pick<ComponentProps<typeof DataTable<T>>, "loading" | "error" | "onRetry" | "filtered" | "onClearFilters" | "caption" | "emptyTitle" | "emptyDescription" | "emptyAction">;
  type Props = Shared & {
    items: T[] | undefined;
    key: (item: T) => string;
    name: (item: T) => string;
    /** Where the row leads; without it `onOpen` opens the object in place. */
    href?: (item: T) => string;
    onOpen?: (item: T) => void;
    /** The mark before the name. Where one row has a mark, its room stays free in the others. */
    dot?: (item: T) => ComponentProps<typeof StatusDot>["state"] | null;
    group?: (item: T) => { id: string; label: string };
    /** Names of the columns after the name; the last one is the quiet action column when `actions` is set. */
    head: Snippet;
    /** Cells after the name, one per `head` column. */
    cells: Snippet<[T]>;
    /** How many columns `head` names. */
    columns: number;
    /** Muted words after the name, on the same line, cut where the room ends. */
    after?: Snippet<[T]>;
    /** The one line of facts below the name on a phone: one element per fact, the dots between them come with it. */
    line: Snippet<[T]>;
    /** On a phone, at the end of the name's line. */
    time?: Snippet<[T]>;
    actions?: Snippet<[T]>;
    /** Below the name: why the last change to this row did not happen (`RowFailure`). */
    failure?: Snippet<[T]>;
    nameHead?: string;
    nameWidth?: string;
  };
  let { items, key, name, href, onOpen, dot, group, head: headCells, cells, columns, after, line, time, actions, failure, nameHead = "Name", nameWidth = "w-[46%]", ...rest }: Props = $props();

  const width = $derived(columns + 1 + (actions ? 1 : 0));
  const marked = $derived(!!dot && !!items?.some((item) => dot(item)));
  /** A turning circle is wider than a dot; the dots beside it then stand in the middle of its room. */
  const turning = $derived(!!dot && !!items?.some((item) => dot(item) === "progress"));
  function open(event: MouseEvent, item: T): void {
    // Real links and buttons inside the row keep their own behaviour, and so does selecting text.
    if ((event.target as HTMLElement).closest("a,button") || getSelection()?.toString()) return;
    if (href) void goto(href(item));
    else onOpen?.(item);
  }
</script>

{#snippet mark(item: T)}
  {#if marked}{@const state = dot?.(item)}<span class={["inline-flex shrink-0 justify-center", turning ? "w-3.5" : "w-2", state === "progress" && "self-center"]}>{#if state}<StatusDot {state} class={state === "progress" ? undefined : "translate-y-[-1px]"} />{/if}</span>{/if}
{/snippet}
{#snippet title(item: T, stretched: boolean)}
  {@const look = "min-w-0 rounded-sm text-left font-medium outline-hidden" + (stretched ? " line-clamp-3 min-h-6 flex-1 [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" : " max-w-full shrink-0 truncate focus-visible:ring-2 focus-visible:ring-ring")}
  {#if href}<a href={href(item)} title={name(item)} class={look}>{name(item)}</a>
  {:else}<button type="button" title={name(item)} class={look} onclick={() => onOpen?.(item)}>{name(item)}</button>{/if}
{/snippet}

<DataTable {items} {key} {group} columns={width} {...rest}>
  {#snippet head()}
    <Table.Head class={nameWidth}>{nameHead}</Table.Head>
    {@render headCells()}
    {#if actions}<Table.Head class="w-24"><span class="sr-only">Actions</span></Table.Head>{/if}
  {/snippet}
  {#snippet row(item)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => open(event, item)}>
      <Table.Cell class="max-w-0">
        <span class="flex min-w-0 items-baseline gap-2.5">
          {@render mark(item)}
          {@render title(item, false)}
          {#if after}<span class="min-w-0 truncate text-body-sm text-muted-foreground">{@render after(item)}</span>{/if}
        </span>
        {@render failure?.(item)}
      </Table.Cell>
      {@render cells(item)}
      {#if actions}<Table.Cell class="py-0"><span class="row-actions justify-end">{@render actions(item)}</span></Table.Cell>{/if}
    </Table.Row>
  {/snippet}
  {#snippet phone(item)}
    <div class="flex items-start gap-2">
      <div class="@container min-w-0 flex-1">
        <!-- With large text the time moves under the name instead of squeezing it. -->
        <span class="flex min-w-0 items-baseline gap-2.5 @max-[16rem]:flex-wrap">{@render mark(item)}{@render title(item, true)}{#if time}<span class={["shrink-0 text-body-sm text-muted-foreground @max-[16rem]:basis-full", marked && (turning ? "@max-[16rem]:pl-6" : "@max-[16rem]:pl-[1.125rem]")]}>{@render time(item)}</span>{/if}</span>
        <div class={["mt-0.5 min-w-0 text-body-sm text-muted-foreground", marked && (turning ? "pl-6" : "pl-[1.125rem]")]}><div class="fact-line">{@render line(item)}</div></div>
        {@render failure?.(item)}
      </div>
      {#if actions}<span class="relative z-10 -my-1.5 flex shrink-0 items-center">{@render actions(item)}</span>{/if}
    </div>
  {/snippet}
</DataTable>
