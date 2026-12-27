<script lang="ts">
  /**
   * The composer of a room. Who is asked to answer, and whether busy agents read it during their current turn,
   * stands in one button inside the field. Sending never locks the text (AGT-6): what was refused is changed
   * and sent again, and the unchanged message after a lost answer is the same request.
   */
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import * as RadioGroup from "#lib/components/ui/radio-group/index.ts";
  import ChatUploads from "#lib/components/portal/ChatUploads.svelte";
  import ComposerField from "#lib/components/portal/ComposerField.svelte";
  import ReplyTarget from "#lib/components/portal/ReplyTarget.svelte";
  import type { ChatRoom, RoomEvent } from "#lib/api/roomChats.ts";
  import { NOBODY_ADDRESSED_ONLINE, ROOM_MEMBER_LABELS, nobodyAddressedOnline, roomPersonName, type RoomAudience, type RoomMemberState } from "#lib/agents/room-delivery.ts";
  import type { RoomDraft } from "../room-drafts.svelte";

  type Props = {
    draft: RoomDraft;
    room: ChatRoom;
    events: RoomEvent[];
    /** The state word per member id, as in the members sheet. */
    states: ReadonlyMap<string, RoomMemberState>;
    writable: boolean;
    onsend: () => void;
  };
  let { draft, room, events, states, writable, onsend }: Props = $props();

  let input = $state<HTMLTextAreaElement | null>(null);
  export function focus() { input?.focus(); }

  const busy = $derived(draft.post.busy);
  const failed = $derived(draft.post.failedAs(draft.message));
  const unconfirmed = $derived(failed !== null && failed.refused === null);
  const nameOf = (rid: string) => {
    const member = room.members.find((m) => m.id === rid);
    return member ? (roomPersonName(member) ?? "Unnamed agent") : "Former member";
  };
  // The button's name starts with the text it shows (WCAG 2.5.3).
  const recipientsText = $derived(`To: ${draft.audience === "note" ? "No reply requested" : draft.audience === "selected" ? draft.recipients.map(nameOf).join(", ") || "Choose agents" : "Everyone"}${draft.duringTurn ? " · during the current turn" : ""}`);
  const replyTarget = $derived(draft.replyTo ? events.find((e) => e.id === draft.replyTo) : undefined);
  const nobodyChosen = $derived(draft.audience === "selected" && !draft.recipients.length);
  // Said before sending, never a block: the draft and Send stay as they are.
  const nobodyOnline = $derived(!unconfirmed && nobodyAddressedOnline(draft.audience, draft.recipients, room.members));
  const canSend = $derived(!busy && !nobodyChosen && draft.dirty && draft.uploads.every((u) => u.state === "ready"));
  function toggle(memberId: string, on: boolean) {
    draft.ask("selected", on ? [...new Set([...draft.recipients, memberId])] : draft.recipients.filter((rid) => rid !== memberId));
  }
  // On a touch screen the whole row is the target, so the control keeps its place in the line.
  const option = "flex min-h-9 items-center gap-2.5 rounded-md px-2 hover:bg-accent pointer-coarse:min-h-11 pointer-coarse:[&>button]:-mx-3";
</script>

{#if !writable}
  <p class="pb-4 pt-2 text-center text-body-sm text-muted-foreground">
    {room.workflow_run_id && room.status === "closed" ? "This run is complete. Its group is closed; history remains readable."
      : room.status === "adjourning" ? "This conference is closing. Outstanding answers can still arrive."
        : room.status === "adjourned" ? "This conference has ended. Its history stays readable."
          : room.status === "disabled" ? "Project rooms are off."
            : "This conversation is closed. Its history stays readable."}
  </p>
{:else}
  {#if failed?.refused}<p role="alert" class="pb-2 text-body-sm text-destructive">Not sent: {failed.refused}</p>{/if}
  <ComposerField id="room-message" label="Message this conversation" placeholder="Write to the room…" maxlength={30000} value={draft.text} oninput={(text) => (draft.text = text)} {onsend}
    {canSend} {busy} sendLabel={unconfirmed ? "Retry send" : "Send"} describedBy={nobodyOnline ? "room-nobody-online" : undefined}
    bind:input {attachments} {tools} context={draft.replyTo ? replying : undefined} note={nobodyOnline || unconfirmed || nobodyChosen ? note : undefined} />
{/if}

{#snippet replying()}<ReplyTarget name={replyTarget?.name ?? "an earlier message"} text={replyTarget?.content} oncancel={() => (draft.replyTo = undefined)} />{/snippet}
{#snippet attachments()}<ChatUploads session={`room:${draft.room}`} items={draft.uploads} onitems={(_, items) => (draft.uploads = items)} disabled={busy} />{/snippet}
{#snippet note()}{#if nobodyOnline}<span id="room-nobody-online">{NOBODY_ADDRESSED_ONLINE}</span>{:else if unconfirmed}Send was not confirmed. Retry keeps the same request.{:else}Choose at least one agent.{/if}{/snippet}

{#snippet tools()}
  <Popover.Root>
    <Popover.Trigger>
      {#snippet child({ props })}
        <button {...props} type="button" aria-label={`${recipientsText}, choose recipients`} class="inline-flex h-8 min-w-0 max-w-full items-center gap-1 rounded-full px-2.5 text-left text-body-sm text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-secondary data-[state=open]:text-foreground"><span class="min-w-0 truncate">{recipientsText}</span><ChevronDown class="h-3.5 w-3.5 shrink-0" aria-hidden="true" /></button>
      {/snippet}
    </Popover.Trigger>
    <Popover.Content side="top" align="start" collisionPadding={12} class="max-h-[min(28rem,var(--bits-popover-content-available-height))] w-80 overflow-y-auto p-2 text-body">
      <p class="px-2 pb-1 pt-1.5 text-caption text-muted-foreground" id="room-audience">Who should answer?</p>
      <RadioGroup.Root class="gap-0" aria-labelledby="room-audience" value={draft.audience} onValueChange={(value) => draft.ask(value as RoomAudience)}>
        <label class={option}><RadioGroup.Item value="everyone" aria-label="Everyone" />Everyone</label>
        <label class={option}><RadioGroup.Item value="selected" aria-label="Choose agents" />Choose agents</label>
        {#if draft.audience === "selected"}
          <div class="pl-6">
            {#each room.members as member (member.id)}
              <label class={option}><Checkbox checked={draft.recipients.includes(member.id)} onCheckedChange={(on) => toggle(member.id, on === true)} /><span class="min-w-0 break-words">{roomPersonName(member) ?? "Unnamed agent"}{#if member.engine !== "server"}<span class="text-muted-foreground">{` · ${ROOM_MEMBER_LABELS[states.get(member.id) ?? "online"]}`}</span>{/if}</span></label>
            {/each}
          </div>
        {/if}
        <label class={option}><RadioGroup.Item value="note" aria-label="Post without requesting replies" />Post without requesting replies</label>
      </RadioGroup.Root>
      <div class="mt-2 border-t pt-2">
        <label class={option} class:text-muted-foreground={draft.audience === "note"}><Checkbox checked={draft.duringTurn} disabled={draft.audience === "note"} aria-describedby="room-timing-help" onCheckedChange={(on) => (draft.immediate = on === true)} />Deliver during the current turn</label>
        <p id="room-timing-help" class="px-2 pb-1 pl-[2.125rem] text-body-sm text-muted-foreground">Busy agents read it at their next step. Nothing is interrupted; Kimi and older wrappers get it after their turn.</p>
      </div>
    </Popover.Content>
  </Popover.Root>
{/snippet}
