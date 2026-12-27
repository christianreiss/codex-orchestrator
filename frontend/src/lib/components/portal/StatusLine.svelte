<script lang="ts">
  /** One step of an agent's work: context, not content, so it stays small and quiet. `live` marks the step it is at now. */
  import type { EventRow } from "#lib/portal/types.ts";
  import { eventText } from "#lib/portal/grouping.ts";
  import { cn } from "#lib/utils/cn.ts";

  let { event, live = false }: { event: EventRow; live?: boolean } = $props();
</script>

<div class="mx-auto w-full max-w-[75ch] text-body-lg">
  <p class={cn("mt-2 min-w-0 whitespace-pre-line break-words text-body-sm text-muted-foreground @xl/chat:pl-11 @xl/chat:pr-18", event.type === "terminal_block" && "font-mono")}>{#if live}<span class="live-dot mr-2 align-[0.1em]" aria-hidden="true"></span>{/if}{eventText(event)}</p>
</div>
