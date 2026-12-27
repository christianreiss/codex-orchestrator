<script lang="ts">
  /** A question the agent asked, where it stands in the conversation. The open one is answered above the composer. */
  import type { Engine, EventRow } from "#lib/portal/types.ts";
  import { eventText } from "#lib/portal/grouping.ts";
  import EngineAvatar from "./EngineAvatar.svelte";
  import MessageFrame from "./MessageFrame.svelte";

  let { event, engine, agentName }: { event: EventRow; engine: Engine; agentName: string } = $props();
</script>

<MessageFrame chat id={`session-event-${event.cursor}`} name={agentName} label={`Question from ${agentName}`} createdAt={event.created_at}>
  {#snippet lead()}<EngineAvatar {engine} size="xs" logo />{/snippet}
  <p class="text-caption text-muted-foreground">Question</p>
  <p class="whitespace-pre-wrap break-words">{eventText(event)}</p>
</MessageFrame>
