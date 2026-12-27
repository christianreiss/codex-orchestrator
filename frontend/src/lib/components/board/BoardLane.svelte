<script lang="ts">
  /**
   * One lane: a quiet tinted column with its title and count always in view and its cards scrolling
   * under it. The count is every card of the lane, also those up in Questions, and a line says how many
   * that are. With a WIP limit it reads "4 of 3" and a plain "Over limit" (an advisory, never a tone). A
   * card dropped here is only offered to the page, whose rules decide.
   */
  import type { Snippet } from "svelte";
  import Info from "@lucide/svelte/icons/info";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { edgeFade } from "#lib/utils/edge-fade.ts";
  import { wipWords } from "./board-model.ts";

  type Props = {
    id: string;
    title: string;
    /** The cards standing in it. */
    count: number;
    wipLimit?: number | null;
    /** What the limit counts: every active card of the lane, whatever the filters show. */
    laneCount?: number;
    /** How many more of its cards are up in the Questions lane. */
    asking?: number;
    meaning?: string | null;
    /** `column`: beside the others at full height. `strip`: the Questions lane, one row of cards above them. `page`: the only lane on a phone. */
    shape?: "column" | "strip" | "page";
    /** While a card is dragged: may it land here? */
    target?: "open" | "closed" | null;
    onDropCard?: (cardNumber: number) => void;
    children: Snippet;
  };
  let { id, title, count, wipLimit = null, laneCount, asking = 0, meaning = null, shape = "column", target = null, onDropCard, children }: Props = $props();

  const total = $derived(count + asking);
  const wip = $derived(wipWords({ key: id, title, wip_limit: wipLimit, count: laneCount ?? total }));
  let over = $state(false);

  function dragOver(event: DragEvent) {
    if (!onDropCard || target === "closed" || !event.dataTransfer?.types.includes("text/x-board-card")) return;
    event.preventDefault();
    over = true;
  }
  function drop(event: DragEvent) {
    over = false;
    const number = Number(event.dataTransfer?.getData("text/x-board-card") || NaN);
    if (!onDropCard || !Number.isInteger(number)) return;
    event.preventDefault();
    onDropCard(number);
  }
</script>

<section
  class={cn(
    "flex min-w-0 flex-col rounded-xl bg-canvas transition-[background-color,box-shadow,opacity] duration-operator",
    shape === "column" ? "h-full w-[17.5rem] shrink-0" : "w-full",
    target === "closed" && "opacity-50",
    over && "bg-accent ring-2 ring-primary/60",
  )}
  aria-labelledby="lane-{id}"
  ondragover={dragOver}
  ondragleave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) over = false; }}
  ondrop={drop}
  data-lane={id}
>
  <!-- On a phone the select above the lane already names it. -->
  <header class={cn("flex min-h-10 min-w-0 items-center gap-2 px-3 pt-1", shape === "page" && !wip && !meaning && "sr-only")}>
    <h3 id="lane-{id}" class={cn("min-w-0 truncate text-body font-semibold", shape === "page" && "sr-only")} {title}>{title}</h3>
    {#if wip}<span class="whitespace-nowrap text-body-sm text-muted-foreground"><span class="tabular-nums">{wip.text}</span>{#if wip.over}<span class="ml-2 font-medium text-foreground">Over limit</span>{/if}</span>
    {:else}<span class={cn("text-body-sm tabular-nums text-muted-foreground", shape === "page" && "sr-only")} aria-label={`${count} ${count === 1 ? "card" : "cards"}`} role="img">{count}</span>{/if}
    {#if meaning}<InfoTip label="About {title}" class="-ml-1 min-h-7 min-w-7 shrink-0 justify-center text-muted-foreground hover:text-foreground"><Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<p class="text-body-sm">{meaning}</p>{/snippet}</InfoTip>{/if}
  </header>
  {#if total === 0}
    <p class={cn("px-3 pb-3 text-body-sm text-muted-foreground", shape === "page" && "pt-3")}>No cards</p>
  {:else}
    <div use:edgeFade class={cn("min-w-0 gap-2 px-2 pb-2 pt-1", shape === "strip" ? "edge-fade flex overflow-x-auto [&>*]:w-[16.5rem] [&>*]:shrink-0" : "flex flex-col", shape === "page" && "pt-2", shape === "column" && "min-h-0 flex-1 overflow-y-auto overscroll-contain")}>
      {@render children()}
      {#if asking}<p class="px-1 py-1 text-body-sm text-muted-foreground">{asking}{count ? " more" : ""} in Questions</p>{/if}
    </div>
  {/if}
</section>
