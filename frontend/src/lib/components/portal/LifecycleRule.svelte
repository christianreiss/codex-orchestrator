<script lang="ts">
  /** A session's own milestones (started, resumed, completed, failed). They stay visible while routine steps fold. */
  import type { EventRow } from "#lib/portal/types.ts";
  import { eventText } from "#lib/portal/grouping.ts";
  import { clockTime } from "#lib/portal/browser.ts";

  let { event }: { event: EventRow } = $props();
</script>

<p class="mx-auto mt-6 max-w-[75ch] text-balance text-center text-caption {event.type === 'failed' ? 'text-destructive' : 'font-normal text-muted-foreground'}">{eventText(event)} · {clockTime(event.created_at)}</p>
