<script lang="ts">
  /**
   * One card as a raised sheet: its title first, then quietly its number, lane and labels, who holds it
   * and when it is due. "Waiting for you" is its only amber (C1, BRD-1); a free card says nothing about
   * a holder. The whole tile opens the card. A fine pointer can lift it; the sheet's Move is the equal path.
   */
  import { StatusDot, Timestamp } from "#lib/components/page/index.ts";
  import type { BoardMember, CardSummary } from "#lib/api/board.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import BoardPerson from "./BoardPerson.svelte";
  import { holderWords, prioWord, waitingWords, waitsOnWords } from "./board-model.ts";

  type Props = {
    card: CardSummary;
    href: string;
    me: string | null;
    members: readonly BoardMember[] | undefined;
    /** How many of its questions wait for the operator, once the inbox is read. */
    questions?: number;
    /** Say the lane too: in the Questions lane a card keeps its own (BRD-2). */
    showLane?: boolean;
    draggable?: boolean;
    /** This card is being dragged: its place stays, faded. */
    lifted?: boolean;
    onOpen: (card: CardSummary) => void;
    onDragStart?: (card: CardSummary, event: DragEvent) => void;
    onDragEnd?: () => void;
  };
  let { card, href, me, members, questions, showLane = false, draggable = false, lifted = false, onOpen, onDragStart, onDragEnd }: Props = $props();

  const waiting = $derived(waitingWords(card, me, members, questions));
  const holder = $derived(holderWords(card.lease, members, me));
  const holderLine = $derived([holder.text, card.lease?.role, holder.lapsesAt && `Hold ends ${formatTime(holder.lapsesAt, { zone: false })}`].filter(Boolean).join(" · "));
  const prio = $derived(prioWord(card.prio));
  const waitsOn = $derived(waitsOnWords(card));
  const facts = $derived([showLane && card.column_title, ...card.labels].filter(Boolean));
  const overdue = $derived(!!card.due_at && Date.parse(card.due_at) < Date.now());

  /** The browser's drag picture is a copy of the tile, slightly turned, as if picked up. */
  function start(event: DragEvent) {
    const tile = event.currentTarget as HTMLElement;
    const box = tile.getBoundingClientRect();
    const copy = tile.cloneNode(true) as HTMLElement;
    copy.classList.add("shadow-pop");
    Object.assign(copy.style, { position: "fixed", top: "0", left: "-200vw", width: `${box.width}px`, rotate: "1.5deg" });
    document.body.append(copy);
    event.dataTransfer?.setDragImage(copy, event.clientX - box.left, event.clientY - box.top);
    setTimeout(() => copy.remove());
    onDragStart?.(card, event);
  }
</script>

<article
  class={cn("relative flex min-w-0 flex-col gap-1.5 rounded-lg bg-card px-3 py-2.5 text-body-sm text-muted-foreground shadow-hairline transition-[box-shadow,opacity,background-color] duration-operator", draggable ? "cursor-grab hover:shadow-pop active:cursor-grabbing" : "hover:bg-muted", lifted && "opacity-40")}
  draggable={draggable ? "true" : undefined}
  ondragstart={start}
  ondragend={onDragEnd}
  data-card={card.number}
>
  <h4 class="min-w-0 text-body font-medium text-foreground">
    <span class="sr-only">#{card.number}</span>
    <a
      {href}
      draggable="false"
      class="line-clamp-3 rounded-lg outline-hidden [overflow-wrap:anywhere] after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
      onclick={(event) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) { event.preventDefault(); onOpen(card); } }}
    >{card.title}</a>
  </h4>
  <p class="min-w-0 break-words"><span class="tabular-nums" aria-hidden="true">#{card.number}</span>{#if prio}{" · "}<span class={card.prio === "urgent" ? "font-medium text-foreground" : undefined}>{prio}</span>{/if}{#each facts as fact (fact)}{" · "}{fact}{/each}</p>
  {#if waiting?.mine}<p class="flex items-center gap-1.5 font-medium text-warning"><StatusDot state="attention" />{waiting.text}</p>
  {:else if waiting}<p>{waiting.text}</p>{/if}
  {#if waitsOn}<p>{waitsOn}</p>{/if}
  {#if card.blocked_reason}<p class="break-words">Blocked: {card.blocked_reason}</p>{/if}
  {#if !holder.free || card.due_at}
    <div class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
      {#if !holder.free}<div class="flex min-w-0 items-center gap-1.5"><BoardPerson id={card.lease?.holder_id ?? null} {members} /><span class="min-w-0 text-foreground">{holderLine}</span></div>{/if}
      {#if card.due_at}<span class={cn("ml-auto whitespace-nowrap", holder.free && "ml-0", overdue && "font-medium text-foreground")}>Due <Timestamp value={card.due_at} compact /></span>{/if}
    </div>
  {/if}
</article>
