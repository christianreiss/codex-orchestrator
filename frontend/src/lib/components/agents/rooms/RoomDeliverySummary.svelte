<script lang="ts">
  import { ROOM_RECIPIENT_LABELS, roomAskText, type RoomAsk, type RoomRecipientState } from "#lib/agents/room-delivery.ts";

  /** How far one own room message got: "2 of 3 answered · 1 working", expandable per recipient. */
  let { ask }: { ask: RoomAsk } = $props();

  // Words carry the meaning (VIS-4); a recipient without an answer is only emphasised, never destructive.
  const tone = (state: RoomRecipientState) =>
    state === "not_reached" || state === "expired" || state === "failed" || state === "no_answer"
      ? "font-medium text-foreground"
      : "";
</script>

<details class="w-full text-caption text-muted-foreground">
  <summary class="min-h-8 cursor-pointer py-1 pointer-coarse:min-h-11">{roomAskText(ask)}</summary>
  <ul class="mt-1 space-y-0.5" aria-label="Who was asked">
    {#each ask.recipients as recipient (recipient.address_id)}<li class="break-words">
        <span>{recipient.name ?? "Former member"}</span> ·
        <span class={tone(recipient.state)}>{ROOM_RECIPIENT_LABELS[recipient.state]}</span>
      </li>{/each}
  </ul>
</details>
