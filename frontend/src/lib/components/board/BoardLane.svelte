<script lang="ts">
  /**
   * One lane: its title, the card count as a neutral figure, the WIP limit as
   * "4 of 3" with the muted "Over limit" (an advisory, never a tone), and its
   * tiles. A fine pointer may drop a card here; the drop only asks the page to
   * move it, and the page lets the server's rules decide (missing requirements
   * open the transition dialog).
   */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { wipWords } from "./board-model";

  type Props = {
    id: string;
    title: string;
    count: number;
    wipLimit?: number | null;
    /** Every active card the lane holds, also those shown in the Questions lane; WIP counts these. */
    laneCount?: number;
    meaning?: string | null;
    /** The derived Questions lane: a band above the lanes, not a drop target. */
    band?: boolean;
    dropEnabled?: boolean;
    onDropCard?: (cardNumber: number) => void;
    children: Snippet;
    empty?: string;
  };
  let { id, title, count, wipLimit = null, laneCount, meaning = null, band = false, dropEnabled = false, onDropCard, children, empty = "No cards" }: Props = $props();

  const wip = $derived(wipWords({ key: id, title, wip_limit: wipLimit, count: laneCount ?? count }));
  let over = $state(false);
  const headingId = $derived(`lane-${id}`);

  function drop(event: DragEvent) {
    over = false;
    const raw = event.dataTransfer?.getData("text/x-board-card");
    const number = raw ? Number(raw) : NaN;
    if (!Number.isInteger(number)) return;
    event.preventDefault();
    onDropCard?.(number);
  }
</script>

<section
  class={cn(
    "flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3",
    band ? "w-full" : "w-72 shrink-0",
    over && "ring-2 ring-primary",
  )}
  aria-labelledby={headingId}
  ondragover={(event) => { if (dropEnabled && event.dataTransfer?.types.includes("text/x-board-card")) { event.preventDefault(); over = true; } }}
  ondragleave={() => (over = false)}
  ondrop={dropEnabled ? drop : undefined}
  data-lane={id}
>
  <header class="flex min-w-0 flex-wrap items-baseline gap-x-2">
    <h3 id={headingId} class="min-w-0 break-words text-body font-semibold">{title}</h3>
    <span class="text-body-sm tabular-nums text-muted-foreground" aria-label={`${count} ${count === 1 ? "card" : "cards"}`}>{count}</span>
    {#if wip}<span class="text-body-sm text-muted-foreground">· WIP {wip.text}{wip.over ? " · Over limit" : ""}</span>{/if}
  </header>
  {#if meaning}<p class="text-body-sm text-muted-foreground">{meaning}</p>{/if}
  {#if count === 0}
    <p class="text-body-sm text-muted-foreground">{empty}</p>
  {:else}
    <div class={cn("grid min-w-0 gap-2", band && "grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))]")}>
      {@render children()}
    </div>
  {/if}
</section>
