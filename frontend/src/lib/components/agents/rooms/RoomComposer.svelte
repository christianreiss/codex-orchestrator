<script lang="ts">
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import ChatUploads from "#lib/components/portal/ChatUploads.svelte";
  import { roomSendImmediate, type ChatRoom, type RoomDraft, type RoomEvent } from "#lib/api/roomChats.ts";
  import {
    NOBODY_ADDRESSED_ONLINE,
    ROOM_MEMBER_LABELS,
    nobodyAddressedOnline,
    roomPersonName,
    type RoomMemberState,
  } from "#lib/agents/room-delivery.ts";

  let {
    id,
    draft = $bindable(),
    room,
    events,
    states,
    writable,
    busy,
    onsend,
  }: {
    id: string;
    draft: RoomDraft;
    room: ChatRoom;
    events: RoomEvent[];
    /** The state word per member id, as in the members sheet. */
    states: ReadonlyMap<string, RoomMemberState>;
    writable: boolean;
    busy: boolean;
    onsend: () => void;
  } = $props();

  let input = $state<HTMLTextAreaElement>();
  export function focus() {
    input?.focus();
  }

  const selectedNames = $derived(
    draft.recipients.map((rid) => {
      const member = room.members.find((m) => m.id === rid);
      return member ? (roomPersonName(member) ?? "Unnamed agent") : "Former member";
    }),
  );
  // The trigger shows "To: …"; its name starts with that text (WCAG 2.5.3).
  const recipientsText = $derived(
    `To: ${draft.audience === "note" ? "No reply requested" : draft.audience === "selected" ? selectedNames.join(", ") || "Choose agents" : "Everyone"}`,
  );
  const immediate = $derived(roomSendImmediate(draft));
  const replyTarget = $derived(draft.replyTo ? events.find((e) => e.id === draft.replyTo) : undefined);
  // Honest before sending: a passive line, never a block. The draft and Send stay as they are.
  const nobodyOnline = $derived(
    !draft.pending && nobodyAddressedOnline(draft.audience, draft.recipients, room.members),
  );
  function mention(memberId: string) {
    if (!memberId || draft.pending) return;
    if (!room.members.some((m) => m.id === memberId)) return;
    draft.audience = "selected";
    draft.recipients = [...new Set([...draft.recipients, memberId])];
  }
</script>

{#if !writable}<p class="border-t p-4 text-body-sm text-muted-foreground">
    {room.workflow_run_id && room.status === "closed"
      ? "This run is complete. Its group is closed; history remains readable."
      : room.status === "adjourning"
        ? "This conference is closing. Outstanding answers can still arrive."
        : room.status === "adjourned"
          ? "This conference has ended. Its retained history remains readable."
          : room.status === "disabled"
            ? "Scope coordination is disabled."
            : "Sending is unavailable until the conversation refreshes."}
  </p>
{:else}
  {#if draft.replyTo}<div class="flex items-center justify-between border-t px-4 py-2 text-caption">
      <span class="min-w-0 flex-1"
        ><strong>Replying to {replyTarget?.name ?? "an earlier message"}</strong><span
          class="block line-clamp-2 break-words">{replyTarget?.content}</span
        ></span
      ><button type="button" class="min-h-8 underline underline-offset-4 pointer-coarse:min-h-11" disabled={!!draft.pending} onclick={() => (draft.replyTo = undefined)}>Cancel reply</button>
    </div>{/if}
  <form
    class="shrink-0 border-t px-3 py-2 sm:px-4"
    onsubmit={(e) => {
      e.preventDefault();
      onsend();
    }}
  >
    <div class="mx-auto grid max-w-[75ch] grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-2">
      <ChatUploads
        session={`room:${id}`}
        items={draft.uploads}
        onitems={(_, items) => (draft.uploads = items)}
        disabled={busy || !!draft.pending}
      />
      <label for="room-message" class="sr-only">Message this conversation</label><!-- slop-ok: chat composer; grows with its content and sends on a key, unlike the form Textarea --><textarea
        id="room-message"
        bind:this={input}
        bind:value={draft.text}
        readonly={!!draft.pending}
        disabled={busy}
        rows="1"
        maxlength="30000"
        placeholder="Write to the room…"
        aria-keyshortcuts="Control+Enter Meta+Enter"
        aria-describedby={nobodyOnline ? "room-nobody-online" : undefined}
        class="block max-h-40 min-h-9 w-full resize-none [field-sizing:content] rounded border border-input bg-background px-3 py-2 text-body-sm"
        onkeydown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
            e.preventDefault();
            onsend();
          }
        }}></textarea>
      <Button
        type="submit"
        size="sm"
        disabled={busy ||
          (!draft.pending && draft.audience === "selected" && !draft.recipients.length) ||
          (!draft.text.trim() && !draft.uploads.length) ||
          draft.uploads.some((u) => u.state !== "ready")}
        >{busy ? "Sending…" : draft.pending ? "Retry send" : "Send"}</Button
      >
      <div class="col-span-full flex flex-wrap items-center gap-2">
        <Popover.Root>
          <Popover.Trigger>
            {#snippet child({ props })}<button
                {...props}
                type="button"
                disabled={busy || !!draft.pending}
                aria-label={`${recipientsText}, choose recipients`}
                class="min-h-9 max-w-full rounded border border-input px-3 text-left text-body-sm pointer-coarse:min-h-11"
              >
                {recipientsText}
              </button>{/snippet}
          </Popover.Trigger>
          <Popover.Content align="start" class="max-h-[min(20rem,var(--bits-popover-content-available-height))]">
            <fieldset disabled={busy || !!draft.pending} class="space-y-2 text-body-sm">
              <legend class="mb-2 font-medium">Who should answer?</legend>
              <label class="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11"
                ><input
                  type="radio"
                  name="room-audience"
                  checked={(draft.audience ?? "everyone") === "everyone"}
                  onchange={() => {
                    draft.audience = "everyone";
                    draft.recipients = [];
                  }}
                />Everyone</label
              >
              <label class="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11"
                ><input
                  type="radio"
                  name="room-audience"
                  checked={draft.audience === "selected"}
                  onchange={() => (draft.audience = "selected")}
                />Choose agents</label
              >
              {#if draft.audience === "selected"}<div class="space-y-1 pl-4">
                  {#each room.members as member (member.id)}<label
                      class="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11"
                      ><Checkbox
                        checked={draft.recipients.includes(member.id)}
                        onCheckedChange={(on) => {
                          if (on) mention(member.id);
                          else draft.recipients = draft.recipients.filter((r) => r !== member.id);
                        }}
                      /><span
                        >{roomPersonName(member) ?? "Unnamed agent"}{member.engine === "server"
                          ? ""
                          : ` · ${ROOM_MEMBER_LABELS[states.get(member.id) ?? "online"]}`}</span
                      ></label
                    >{/each}
                </div>{/if}
              <label class="flex min-h-9 items-center gap-2 border-t pt-2 pointer-coarse:min-h-11"
                ><input
                  type="radio"
                  name="room-audience"
                  checked={draft.audience === "note"}
                  onchange={() => {
                    draft.audience = "note";
                    draft.recipients = [];
                  }}
                />Post without requesting replies</label
              >
            </fieldset>
          </Popover.Content>
        </Popover.Root>
        <label
          class="flex min-h-9 items-center gap-2 text-body-sm pointer-coarse:min-h-11"
          class:text-muted-foreground={draft.audience === "note"}
          ><Checkbox
            checked={immediate}
            disabled={busy || !!draft.pending || draft.audience === "note"}
            aria-describedby={immediate ? "room-timing-help" : undefined}
            onCheckedChange={(on) => (draft.immediate = on)}
          />Deliver during the current turn</label
        >
      </div>
      {#if immediate}<p id="room-timing-help" class="col-span-full text-caption text-muted-foreground">
          Busy agents see it at their next step while their work keeps running. Nothing is interrupted; agents that cannot take it yet (Kimi, older wrappers) get it after the current turn.
        </p>{/if}
      {#if nobodyOnline}<p id="room-nobody-online" class="col-span-full text-caption text-muted-foreground">
          {NOBODY_ADDRESSED_ONLINE}
        </p>{/if}
      {#if draft.pending || (draft.audience === "selected" && !draft.recipients.length)}
        <p class="col-span-full text-caption text-muted-foreground">
          {draft.pending ? "Send was not confirmed. Retry keeps the same request." : "Choose at least one agent."}
        </p>
      {/if}
    </div>
  </form>
{/if}
