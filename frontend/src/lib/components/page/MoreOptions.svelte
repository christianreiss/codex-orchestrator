<script lang="ts">
  /**
   * The rarely used rest of a form or an editor, one quiet line until somebody wants it. `summary` says
   * what is set in there while it is closed ("30 days, 5 GiB"). Closed fields stay in the page only when
   * `keep` is set (a native form that submits them); a field with an error opens it through `open`.
   */
  import type { Snippet } from "svelte";
  import { slide } from "svelte/transition";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { motionMs } from "#lib/utils/motion.ts";
  import { cn } from "#lib/utils/cn.ts";

  /** `reveal`: scroll what was opened into view, for the last row of a column that scrolls. */
  type Props = { label?: string; summary?: string; open?: boolean; keep?: boolean; reveal?: boolean; children: Snippet; class?: string; testId?: string };
  let { label = "More options", summary, open = $bindable(false), keep = false, reveal = false, children, class: className, testId }: Props = $props();
  const uid = $props.id();
</script>

<div class={cn("min-w-0", className)} data-testid={testId}>
  <button type="button" class="-ml-1 inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md py-1 pl-1 pr-2 text-left text-body text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11" aria-expanded={open} aria-controls="{uid}-more" onclick={() => (open = !open)}>
    <ChevronRight class={cn("h-4 w-4 shrink-0 transition-transform duration-operator", open && "rotate-90")} aria-hidden="true" />
    <span class="max-w-[calc(100%-1.375rem)] shrink-0 font-medium">{label}</span>
    {#if summary && !open}<span class="truncate text-body-sm">{summary}</span>{/if}
  </button>
  {#if keep}
    <div id="{uid}-more" hidden={!open} class="space-y-4 pt-3">{@render children()}</div>
  {:else if open}
    <div id="{uid}-more" transition:slide={{ duration: motionMs(180) }} onintroend={(event) => { if (reveal) event.currentTarget.scrollIntoView({ block: "nearest", behavior: motionMs(1) ? "smooth" : "auto" }); }}><div class="space-y-4 pt-3">{@render children()}</div></div>
  {/if}
</div>
