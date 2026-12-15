<script lang="ts">
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import Users from "@lucide/svelte/icons/users";
  import Info from "@lucide/svelte/icons/info";
  import { Button } from "#lib/components/ui/button/index.ts";
  import type { ChatRoom } from "#lib/api/roomChats.ts";
  import { isLiveRoomStatus, roomCountsText, type RoomCounts } from "#lib/agents/room-delivery.ts";

  let {
    room,
    counts,
    membersOpen,
    onback,
    onmembers,
  }: {
    room: ChatRoom | undefined;
    counts: RoomCounts | null;
    membersOpen: boolean;
    onback: () => void;
    onmembers: () => void;
  } = $props();

  let heading = $state<HTMLHeadingElement>();
  $effect(() => {
    if (heading) heading.focus({ preventScroll: true });
  });

  const kind = $derived(
    room?.kind === "conference"
      ? "Conference"
      : room?.kind === "group"
        ? room.builtin ? "Built-in group" : "Group"
        : room?.kind === "host"
          ? "Host room"
          : room?.kind === "project"
            ? "Project room"
            : "Room",
  );
  // A room that no longer takes messages says so; live counts beside "ended" would contradict it.
  const ENDED: Record<string, string> = { adjourned: "Ended", closed: "Closed", disabled: "Disabled" };
  const ended = $derived(room && !isLiveRoomStatus(room.status) ? (ENDED[room.status] ?? room.status) : null);
</script>

<header class="flex shrink-0 items-center gap-2 border-b px-2 py-1.5 sm:px-4">
  <Button variant="ghost" size="icon" class="lg:hidden" aria-label="Back to conversations" onclick={onback}
    ><ArrowLeft class="h-4 w-4" /></Button
  >
  <span class="grid h-9 w-9 shrink-0 place-content-center rounded-md bg-muted"><Users class="h-5 w-5" /></span>
  <div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
    <h2
      bind:this={heading}
      tabindex="-1"
      class="min-w-0 [overflow-wrap:anywhere] text-body font-semibold focus-visible:ring-2 focus-visible:ring-ring"><!-- slop-ok: programmatic focus target (tabindex=-1) -->
      {room?.title ?? "Conversation"}
    </h2>
    <p class="text-caption text-muted-foreground">
      {kind}{#if room}{" · "}{#if ended}{ended}{:else if counts}<button
            type="button"
            class="min-h-8 underline-offset-4 hover:underline focus-visible:underline pointer-coarse:min-h-11"
            aria-haspopup="dialog"
            aria-expanded={membersOpen}
            onclick={onmembers}>{roomCountsText(counts)}</button
          >{#if room.status === "adjourning"}{" · Closing"}{/if}{/if}{/if}{#if room?.owner_admin_id}{" · Operator chaired"}{/if}
    </p>
  </div>
  <Button
    variant="ghost"
    size="icon"
    aria-label="Participants"
    aria-haspopup="dialog"
    aria-expanded={membersOpen}
    onclick={onmembers}><Info class="h-4 w-4" /></Button
  >
</header>
