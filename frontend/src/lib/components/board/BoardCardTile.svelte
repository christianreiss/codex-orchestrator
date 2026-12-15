<script lang="ts">
  /**
   * One card on the board: number, title (two lines; the sheet has the rest),
   * the prio word only when it is not normal, labels as neutral badges, the due
   * date muted even when past, the holder line only while someone holds the card (a free card is the normal case, so it says nothing, C1), the question
   * marker and an unmet dependency. Only "Waiting for you" carries the warning
   * glyph and tone (C1); everything else is plain or muted words.
   *
   * The title is the card's link (opens the card sheet); dragging is offered
   * only for fine pointers, with the sheet's Move as the equivalent path.
   */
  import { WarningIcon } from "#lib/verdict/tone-icons.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { holderWords, prioWord, waitingWords, waitsOnWords } from "./board-model";
  import type { BoardMember, CardSummary } from "#lib/api/board.ts";
  import { formatTime } from "#lib/utils/format.ts";

  type Props = {
    card: CardSummary;
    href: string;
    me: string | null;
    members: readonly BoardMember[] | undefined;
    /** Show the real lane word (in the Questions lane, a card keeps its lane). */
    showLane?: boolean;
    draggable?: boolean;
    onOpen: (card: CardSummary) => void;
    onDragStart?: (card: CardSummary, event: DragEvent) => void;
  };
  let { card, href, me, members, showLane = false, draggable = false, onOpen, onDragStart }: Props = $props();

  const waiting = $derived(waitingWords(card, me, members));
  const holder = $derived(holderWords(card.lease, members, me));
  const prio = $derived(prioWord(card.prio));
  const waitsOn = $derived(waitsOnWords(card));
  const headingId = $derived(`card-tile-${card.id}`);
  // One string, so the separators keep their spaces (Svelte trims the edges of a block's text).
  const holderSuffix = $derived(`${card.lease?.role ? ` · ${card.lease.role}` : ""}${holder.lapsesAt ? ` · Lapses ${formatTime(holder.lapsesAt)}` : ""}`);
</script>

<article
  class="min-w-0 space-y-1 rounded-md border border-border bg-card p-3 text-body-sm"
  aria-labelledby={headingId}
  draggable={draggable ? "true" : undefined}
  ondragstart={(event) => onDragStart?.(card, event)}
  data-card={card.number}
>
  <h4 id={headingId} class="min-w-0 text-body font-medium">
    <a
      {href}
      class="line-clamp-2 break-words hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      onclick={(event) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) { event.preventDefault(); onOpen(card); } }}
    ><span class="text-muted-foreground tabular-nums">#{card.number}</span> {card.title}</a>
  </h4>
  {#if showLane && card.column_title}<p class="text-muted-foreground">{card.column_title}</p>{/if}
  {#if waiting}
    {#if waiting.mine}
      <p class="flex items-center gap-1 font-medium text-warning-muted-foreground"><WarningIcon class="h-4 w-4 shrink-0" aria-hidden="true" />{waiting.text}</p>
    {:else}
      <p class="text-muted-foreground">{waiting.text}</p>
    {/if}
  {/if}
  {#if prio || card.labels.length || card.due_at}
    <div class="flex flex-wrap items-center gap-1.5">
      {#if prio}<span>{prio}</span>{/if}
      {#each card.labels as label (label)}<Badge variant="outline">{label}</Badge>{/each}
      {#if card.due_at}<span class="text-muted-foreground">Due <Timestamp value={card.due_at} compact /></span>{/if}
    </div>
  {/if}
  {#if !holder.free}
    <p class="text-muted-foreground"><span class="text-foreground">{holder.text}</span>{holderSuffix}</p>
  {/if}
  {#if waitsOn}<p class="text-muted-foreground">{waitsOn}</p>{/if}
  {#if card.blocked_reason}<p class="break-words text-muted-foreground">Blocked: {card.blocked_reason}</p>{/if}
</article>
