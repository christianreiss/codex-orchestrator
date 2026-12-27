<script lang="ts">
  /** How far one own room message got ("2 of 3 answered · 1 working"); it opens to one line per recipient. */
  import { slide } from "svelte/transition";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import { ROOM_RECIPIENT_LABELS, roomAskText, type RoomAsk, type RoomRecipientState } from "#lib/agents/room-delivery.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";

  let { ask }: { ask: RoomAsk } = $props();
  let open = $state(false);
  // A recipient without an answer is only emphasised, never destructive (VIS-4).
  const unanswered = (state: RoomRecipientState) => ["not_reached", "expired", "failed", "no_answer"].includes(state);
</script>

<div class="min-w-0 max-w-full text-body-sm text-muted-foreground">
  <button type="button" class="ml-auto flex min-h-6 items-center gap-1 rounded-sm text-right outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={open} onclick={() => (open = !open)}><span>{roomAskText(ask)}</span><ChevronDown class={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200", open && "rotate-180")} aria-hidden="true" /></button>
  {#if open}
    <ul class="mt-1 space-y-0.5 text-right" aria-label="Who was asked" transition:slide={{ duration: motionMs(180) }}>
      {#each ask.recipients as recipient (recipient.address_id)}<li class="break-words"><span>{recipient.name ?? "Former member"}</span> · <span class={unanswered(recipient.state) ? "font-medium text-foreground" : ""}>{ROOM_RECIPIENT_LABELS[recipient.state]}</span></li>{/each}
    </ul>
  {/if}
</div>
