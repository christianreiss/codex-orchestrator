<script lang="ts">
  /** What this room is and who is there; pressing the count or the icon opens the participants. */
  import UsersIcon from "@lucide/svelte/icons/users";
  import { IconAction } from "#lib/components/page/index.ts";
  import type { ChatRoom } from "#lib/api/roomChats.ts";
  import { isLiveRoomStatus, roomCountsText, type RoomCounts } from "#lib/agents/room-delivery.ts";
  import { focusTitle } from "#lib/utils/restore-focus.ts";
  import PaneHeader from "../PaneHeader.svelte";
  import RoomIcon from "./RoomIcon.svelte";

  type Props = { room: ChatRoom | undefined; counts: RoomCounts | null; onback: () => void; onmembers: () => void };
  let { room, counts, onback, onmembers }: Props = $props();

  let heading = $state<HTMLHeadingElement | null>(null);
  $effect(() => focusTitle(heading));

  const KIND: Record<string, string> = { conference: "Conference", group: "Group", host: "Host room", project: "Project room" };
  // A room that no longer takes messages says so; live counts beside "ended" would contradict it.
  const ENDED: Record<string, string> = { adjourned: "Ended", closed: "Closed", disabled: "Disabled" };
  const ended = $derived(room && !isLiveRoomStatus(room.status) ? (ENDED[room.status] ?? room.status) : null);
</script>

<PaneHeader title={room?.title ?? "Conversation"} bind:heading {onback}>
  {#snippet lead()}<RoomIcon {room} />{/snippet}
  {#snippet line()}
    <p>
      {#if room?.builtin}<span data-builtin-group>Built-in group<span class="hidden @lg/pane:inline">{" · only operators write here"}</span></span>{:else}{room ? KIND[room.kind] ?? "Room" : "Room"}{/if}{#if room}{" · "}{#if ended}{ended}{:else if counts}<button type="button" class="relative rounded-sm outline-hidden transition-colors after:absolute after:inset-0 after:-my-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-haspopup="dialog" onclick={onmembers}>{roomCountsText(counts)}</button>{#if room.status === "adjourning"}{" · Closing"}{/if}{/if}{/if}{#if room?.owner_admin_id}<span class="hidden @lg/pane:inline">{" · Chaired by an operator"}</span>{/if}
    </p>
  {/snippet}
  {#snippet actions()}<IconAction label="Participants" onclick={onmembers}><UsersIcon /></IconAction>{/snippet}
</PaneHeader>
