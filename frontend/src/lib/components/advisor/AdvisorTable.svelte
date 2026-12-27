<script lang="ts">
  /** The advisor's sessions, newest first: who asked, how it stands, what for, what the answer was and which model gave it. */
  import type { AdvisorSessionRow } from "#lib/api/advisor.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { DataTable, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import { answerWords, kindWords, sessionState } from "./advisor-words";

  type Props = { rows: AdvisorSessionRow[] | undefined; loading: boolean; error: Error | null; filtered: boolean; onRetry: () => void; onClear: () => void; onOpen: (row: AdvisorSessionRow) => void };
  let { rows, loading, error, filtered, onRetry, onClear, onOpen }: Props = $props();
</script>

{#snippet who(row: AdvisorSessionRow, cover: boolean)}
  {@const now = sessionState(row)}
  <span class="flex min-w-0 items-baseline gap-2.5">
    <span class="inline-flex w-2 shrink-0">{#if now.dot}<StatusDot state={now.dot} class="translate-y-[-1px]" />{/if}</span>
    <button type="button" class={["min-w-0 rounded-sm text-left font-medium outline-hidden", !row.caller.name && "font-mono text-body-sm", cover ? "line-clamp-2 [overflow-wrap:anywhere] min-h-6 after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring" : "truncate focus-visible:ring-2 focus-visible:ring-ring"]} title={cover ? undefined : (row.caller.name ?? row.caller.address_id)} onclick={() => onOpen(row)}>{row.caller.name ?? row.caller.address_id}</button>
  </span>
{/snippet}
{#snippet state(row: AdvisorSessionRow, brief: boolean)}
  {@const now = sessionState(row)}
  <span class={now.dot === "failed" ? "font-medium text-destructive" : now.dot ? "text-foreground" : undefined}>{now.words}</span>{#if now.note && (!brief || now.dot === "failed")}{" · "}{now.note}{/if}
{/snippet}
{#snippet place(row: AdvisorSessionRow)}
  <span class="shrink-0 whitespace-nowrap text-body-sm text-muted-foreground" title={row.caller.host ?? undefined}>{#if row.caller.engine}<EngineMark engine={row.caller.engine} labelled class="mr-1.5 inline h-3.5 w-3.5 align-[-0.15em]" />{/if}{row.caller.host ? `on ${row.caller.host.split(".")[0]}` : ""}</span>
{/snippet}

<DataTable items={rows} {loading} {error} {onRetry} key={(row) => row.advisor_session_id} emptyTitle="Nobody asked yet" emptyDescription="Agents that want a second opinion show up here with the answer they got." {filtered} onClearFilters={onClear} caption="Advisor sessions" columns={6}>
  {#snippet head()}
    <Table.Head class="w-[40%]">Agent</Table.Head>
    <Table.Head>State</Table.Head>
    <Table.Head>Asked to</Table.Head>
    <Table.Head>Answer</Table.Head>
    <Table.Head class="max-lg:hidden">Model</Table.Head>
    <Table.Head>Asked</Table.Head>
  {/snippet}
  {#snippet row(item: AdvisorSessionRow)}
    <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("a,button")) onOpen(item); }}>
      <Table.Cell class="max-w-0"><span class="flex min-w-0 items-baseline gap-2.5">{@render who(item, false)}{@render place(item)}</span></Table.Cell>
      <Table.Cell class="text-body-sm text-muted-foreground">{@render state(item, false)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm">{kindWords(item.kind)}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm">{#if answerWords(item.verdict)}{answerWords(item.verdict)}{:else}<span class="text-muted-foreground">—</span>{/if}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground max-lg:hidden">{item.model ?? "—"}</Table.Cell>
      <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground"><Timestamp value={item.created_at} /></Table.Cell>
    </Table.Row>
  {/snippet}
  {#snippet phone(item: AdvisorSessionRow)}
    <div class="flex flex-wrap items-baseline gap-x-3">{@render who(item, true)}<span class="ml-auto shrink-0 text-body-sm text-muted-foreground"><Timestamp value={item.created_at} /></span></div>
    <div class="mt-0.5 pl-[1.125rem] text-body-sm text-muted-foreground"><div class="fact-line"><span>{@render state(item, true)}</span><span>{kindWords(item.kind)}</span>{#if answerWords(item.verdict)}<span>{answerWords(item.verdict)}</span>{/if}</div></div>
  {/snippet}
</DataTable>
