<script lang="ts">
  /** The operator asked the agent to close (its note waits for the agent) or ended it by force (the note was only recorded). */
  import type { EventRow } from "#lib/portal/types.ts";
  import { eventText } from "#lib/portal/grouping.ts";
  import { clockTime } from "#lib/portal/browser.ts";

  let { event }: { event: EventRow } = $props();
  const forced = $derived(event.payload.delivery_status === "forced");
</script>

<div class="mx-auto mt-6 max-w-md text-center text-body-sm text-muted-foreground">
  <p class="text-caption text-foreground">{forced ? "Force ended" : "Close requested"} · {clockTime(event.created_at)}</p>
  <p class="mt-0.5 whitespace-pre-wrap break-words">{eventText(event)}</p>
  {#if forced}<p class="mt-0.5">The agent was not able to receive this note.</p>{/if}
</div>
