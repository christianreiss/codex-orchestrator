<script lang="ts">
  /** A question the agent asked, as it stands in the timeline. Answers go through the decision bar. */
  import type { EventRow } from "#lib/portal/types.ts";
  import { eventText } from "#lib/portal/grouping.ts";
  import { clockTime } from "#lib/portal/browser.ts";

  let { event }: { event: EventRow } = $props();
</script>

<article id={`session-event-${event.cursor}`} tabindex="-1" class="my-3 flex flex-col items-start">
  <p class="mb-0.5 pl-3 text-caption text-muted-foreground">Asked · {clockTime(event.created_at)}</p>
  <p class="max-w-[min(88%,40rem)] whitespace-pre-wrap rounded-lg border border-border bg-muted/40 px-3.5 py-2 text-body">{eventText(event)}</p>
</article>
