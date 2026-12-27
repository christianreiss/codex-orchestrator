<script lang="ts">
  /** A row that opens in place: what it is in one line, the rest below it when somebody wants it. Where it is narrow, its buttons go below the name. */
  import type { Snippet } from "svelte";
  import { slide } from "svelte/transition";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { motionMs } from "#lib/utils/motion.ts";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    title: string;
    open?: boolean;
    /** Before the title: a number, a mark. */
    leading?: Snippet;
    /** After the title in quiet ink, on the same line while there is room. Several facts, each marked `data-part`, wrap one by one. */
    meta?: Snippet;
    /** One short fact at the end of the row: a time, a state. */
    end?: Snippet;
    /** Icon buttons at the end of the row, quiet until it is hovered or focused. */
    actions?: Snippet;
    children: Snippet;
    /** The title is a placeholder ("Untitled task") or something not reached yet. */
    muted?: boolean;
    /** A line of a log, not a named thing. */
    light?: boolean;
    /** What is inside stays in place while the row is closed: something typed there is not saved yet. */
    keep?: boolean;
    id?: string;
    onToggle?: (open: boolean) => void;
    class?: string;
    bodyClass?: string;
  };
  let { title, open = $bindable(false), leading, meta, end, actions, children, muted = false, light = false, keep = false, id, onToggle, class: className, bodyClass }: Props = $props();
  const uid = $props.id();
</script>

<div {id} class={cn("@container min-w-0 scroll-mt-24", className)} data-row>
  <div class="relative -mx-2 flex min-h-9 flex-wrap items-start gap-2.5 rounded-md px-2 py-2 transition-colors hover:bg-muted">
    {@render leading?.()}
    <button type="button" class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 text-left outline-hidden after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring pointer-coarse:after:-inset-y-1" aria-expanded={open} aria-controls="{uid}-body" onclick={() => { open = !open; onToggle?.(open); }}>
      <span class={cn("min-w-0 text-body font-medium [overflow-wrap:anywhere]", muted && "font-normal text-muted-foreground", light && "font-normal")}>{title}</span>
      {#if meta}<span class="min-w-0 text-body-sm text-muted-foreground [overflow-wrap:anywhere] has-[>[data-part]]:contents">{@render meta()}</span>{/if}
    </button>
    {#if end}<span class="shrink-0 whitespace-nowrap text-right text-body-sm text-muted-foreground @max-[22rem]:max-w-[45%] @max-[22rem]:shrink @max-[22rem]:whitespace-normal @max-[14rem]:order-last @max-[14rem]:w-full @max-[14rem]:max-w-none">{@render end()}</span>{/if}
    {#if actions}<span class="row-actions relative z-10 -my-1.5 shrink-0 pointer-coarse:-my-3 @max-[22rem]:order-last @max-[22rem]:my-0 @max-[22rem]:w-full @max-[22rem]:justify-end empty:hidden">{@render actions()}</span>{/if}
    <ChevronRight class={cn("mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-operator", open && "rotate-90")} aria-hidden="true" />
  </div>
  {#if open || keep}<div id="{uid}-body" hidden={!open} transition:slide={{ duration: motionMs(180) }}><div class={cn("pb-4 pt-2 text-body", bodyClass)}>{@render children()}</div></div>{/if}
</div>
