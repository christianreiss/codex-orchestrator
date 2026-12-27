<script lang="ts">
  /** The board as a list, grouped by lane in board order, what has an open question first. */
  import { DataTable, StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import type { BoardColumn, BoardMember, CardSummary } from "#lib/api/board.ts";
  import BoardPerson from "./BoardPerson.svelte";
  import { groupCards, holderWords, prioWord, waitingWords } from "./board-model.ts";

  type Props = {
    columns: readonly BoardColumn[];
    cards: readonly CardSummary[];
    members: readonly BoardMember[] | undefined;
    me: string | null;
    /** Per card number: how many of its questions wait for the operator. */
    questions?: ReadonlyMap<number, number>;
    hrefOf: (card: CardSummary) => string;
    onOpen: (card: CardSummary) => void;
  };
  let { columns, cards, members, me, questions, hrefOf, onOpen }: Props = $props();

  type Row = { card: CardSummary; group: string; label: string };
  const grouped = $derived(groupCards(columns, cards, me));
  const rows = $derived<Row[]>([
    ...grouped.questions.map((card) => ({ card, group: "questions", label: "Questions" })),
    ...columns.flatMap((column) => (grouped.lanes.get(column.key) ?? []).map((card) => ({ card, group: column.key, label: column.title }))),
  ]);
  const overdue = (card: CardSummary) => !!card.due_at && Date.parse(card.due_at) < Date.now();
</script>

<!-- On a phone a card is its title and one line: what waits, its number, holder, priority, lane and due date. The rest is in the card. -->
<div class="max-sm:[&_[data-group]]:py-0">
  <DataTable items={rows} key={(row) => row.card.id} caption="Cards by lane" reflow group={(row) => ({ id: row.group, label: row.label })} columns={4}>
    {#snippet head()}
      <Table.Head>Card</Table.Head>
      <Table.Head>Holder</Table.Head>
      <Table.Head>Due</Table.Head>
      <Table.Head>Updated</Table.Head>
    {/snippet}
    {#snippet row({ card, group }: Row)}
      {@const waiting = waitingWords(card, me, members, questions?.get(card.number))}
      {@const holder = holderWords(card.lease, members, me)}
      {@const prio = prioWord(card.prio)}
      <Table.Row class="cursor-pointer" onclick={(event: MouseEvent) => { if (!(event.target as HTMLElement).closest("a")) onOpen(card); }} data-card={card.number}>
        <Table.Cell class="max-w-[48rem]">
          <a href={hrefOf(card)} class="rounded-sm font-medium outline-hidden [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring" onclick={(event) => { if (!event.metaKey && !event.ctrlKey && event.button === 0) { event.preventDefault(); onOpen(card); } }}>{card.title}</a>
          <p class="fact-line text-body-sm text-muted-foreground">
            {#if waiting?.mine}<span class="inline-flex items-center gap-1.5 whitespace-nowrap font-medium text-warning"><StatusDot state="attention" />{waiting.text}</span>{" "}{/if}<span class="tabular-nums">#{card.number}</span>
            {#if !holder.free}<span class="sm:hidden">{holder.text}</span>{" "}{/if}{#if waiting && !waiting.mine}<span>{waiting.text}</span>{" "}{/if}{#if prio}<span class={card.prio === "urgent" ? "font-medium text-foreground" : undefined}>{prio}</span>{" "}{/if}{#if group === "questions" && card.column_title}<span>{card.column_title}</span>{" "}{/if}{#each card.labels as label (label)}<span class="max-sm:hidden">{label}</span>{" "}{/each}{#if card.due_at}<span class="whitespace-nowrap sm:hidden {overdue(card) ? 'font-medium text-foreground' : ''}">Due <Timestamp value={card.due_at} compact /></span>{/if}
          </p>
        </Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm max-sm:hidden!">{#if !holder.free}<span class="flex items-center gap-1.5"><BoardPerson id={card.lease?.holder_id ?? null} {members} />{holder.text}</span>{/if}</Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm {overdue(card) ? 'font-medium' : 'text-muted-foreground'} max-sm:hidden!">{#if card.due_at}<Timestamp value={card.due_at} compact />{/if}</Table.Cell>
        <Table.Cell class="whitespace-nowrap text-body-sm text-muted-foreground max-sm:hidden!"><Timestamp value={card.updated_at} compact /></Table.Cell>
      </Table.Row>
    {/snippet}
  </DataTable>
</div>
