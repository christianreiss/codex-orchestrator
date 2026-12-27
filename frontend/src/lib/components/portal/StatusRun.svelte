<script lang="ts">
  /** Several steps in a row, folded to one line so that they never bury a message. */
  import { slide } from "svelte/transition";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import type { EventRow } from "#lib/portal/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import StatusLine from "./StatusLine.svelte";

  let { events }: { events: EventRow[] } = $props();
  let open = $state(false);
</script>

<div class="mx-auto w-full max-w-[75ch] text-body-lg">
  <button type="button" aria-expanded={open} onclick={() => (open = !open)}
    class="-ml-2 mt-2 inline-flex min-h-7 items-center gap-1 rounded-md px-2 text-body-sm text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring @xl/chat:ml-9">
    {events.length} status updates<ChevronDown class={cn("h-3.5 w-3.5 transition-transform duration-200", open && "rotate-180")} aria-hidden="true" />
  </button>
</div>
{#if open}<div transition:slide={{ duration: motionMs(180) }}>{#each events as event (event.cursor)}<StatusLine {event} />{/each}</div>{/if}
