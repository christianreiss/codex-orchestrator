<script lang="ts">
  /** The memories as a list: what each is called, what it says, who finds it, who changed it last. The row opens it. */
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { DataTable, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { memoryKey } from "#lib/components/memories/atlas-types.ts";
  import MemoryReach from "#lib/components/memories/MemoryReach.svelte";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import type { MemoryGraphNode } from "#lib/api/memories.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { MemoriesState } from "./memories-state.svelte";

  let { state }: { state: MemoriesState } = $props();
  const error = $derived(state.query.isError ? loadFailure(state.query.error, "Could not load memories") : null);
  const says = (item: MemoryGraphNode) => item.summary || item.preview || "";
</script>

<!-- Keys differ at their end, so a long one takes a second line, broken after a dot or a slash. -->
{#snippet name(item: MemoryGraphNode)}<span class={cn(!item.title && "font-mono text-body-sm")}>{#if item.title}{item.title}{:else}{#each memoryKey(item).split(/(?<=[./:])/) as part, index (index)}{#if index}<wbr />{/if}{part}{/each}{/if}</span>{/snippet}

<DataTable
  items={state.tableRows}
  loading={state.query.isLoading}
  {error}
  onRetry={() => void state.query.refetch()}
  key={(row) => row.id}
  filtered={state.hasFilters}
  onClearFilters={() => state.clearFilters()}
  emptyTitle="No memories yet"
  emptyDescription="Agents write down here what they want to find again."
  caption="Memories"
>
  {#snippet head()}
    <Table.Head class="w-64 xl:w-80">Name</Table.Head>
    <Table.Head>What it says</Table.Head>
    <Table.Head class="w-44 max-2xl:hidden">Tags</Table.Head>
    <Table.Head class="w-48 max-lg:hidden">Who finds it</Table.Head>
    <Table.Head class="w-40">Changed</Table.Head>
  {/snippet}
  {#snippet row(item)}
    <Table.Row class="cursor-pointer" onclick={() => state.selectNode(item)}>
      <Table.Cell class="max-w-0"><button type="button" title={memoryKey(item)} class="line-clamp-2 max-w-full rounded-sm text-left font-medium outline-hidden [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring">{@render name(item)}</button></Table.Cell>
      <Table.Cell class="max-w-0 truncate text-body-sm text-muted-foreground" title={says(item)}>{says(item)}</Table.Cell>
      <Table.Cell class="max-w-0 truncate text-body-sm text-muted-foreground max-2xl:hidden">{(item.tags ?? []).join(", ")}</Table.Cell>
      <Table.Cell class="max-w-0 text-body-sm text-muted-foreground max-lg:hidden"><MemoryReach memory={item} class="flex" /></Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><span class="flex items-center gap-2">{#if item.engine}<EngineMark engine={item.engine} labelled class="h-3.5 w-3.5" />{/if}<Timestamp value={item.updated_at} fallback="—" /></span></Table.Cell>
    </Table.Row>
  {/snippet}
  {#snippet phone(item)}
    <span class="flex flex-wrap items-baseline gap-x-3">
      <button type="button" class="line-clamp-3 min-h-6 min-w-0 flex-1 basis-40 rounded-sm text-left font-medium outline-hidden [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" onclick={() => state.selectNode(item)}>{@render name(item)}</button>
      <Timestamp value={item.updated_at} fallback="" class="shrink-0 text-body-sm text-muted-foreground" />
    </span>
    <p class="mt-0.5 flex min-w-0 items-center gap-1.5 text-body-sm text-muted-foreground"><MemoryReach memory={item} class="flex max-w-[45%] shrink-0" />{#if says(item)}<span aria-hidden="true">·</span><span class="min-w-0 truncate">{says(item)}</span>{/if}</p>
  {/snippet}
</DataTable>
