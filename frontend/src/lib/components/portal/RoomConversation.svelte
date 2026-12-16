<script lang="ts">
  import { formatDateTime } from "#lib/utils/format.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { tick, onDestroy } from "svelte";
  import PinIcon from "@lucide/svelte/icons/pin";
  import SmilePlus from "@lucide/svelte/icons/smile-plus";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import {
    MAX_ROOM_PINS,
    QUICK_REACTIONS,
    reactionLabel,
    type PinnedEntry,
    type ReactionSummary,
  } from "#lib/portal/room-annotations.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { api } from "#lib/api/client.ts";
  import {
    roomHistoryOptions,
    roomKeys,
    roomRoot,
    emptyRoomDraft,
    roomSendImmediate,
    type RoomDraft,
    type RoomEvent,
    type RoomHistory,
  } from "#lib/api/roomChats.ts";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  import { agentSessionsQueryOptions } from "#lib/api/agentSessions.ts";
  import {
    isOwnRoomActor, roomActorMember,
    listedRoomRow,
    roomAsk,
    roomCounts,
    roomMemberState,
    roomWorkingMembers,
    type RoomCountFields,
  } from "#lib/agents/room-delivery.ts";
  import RoomHeader from "#lib/components/agents/rooms/RoomHeader.svelte";
  import RoomMembersSheet from "#lib/components/agents/rooms/RoomMembersSheet.svelte";
  import RoomDeliverySummary from "#lib/components/agents/rooms/RoomDeliverySummary.svelte";
  import RoomComposer from "#lib/components/agents/rooms/RoomComposer.svelte";
  import AnnouncementComposer from "#lib/components/agents/rooms/AnnouncementComposer.svelte";
  import MessageFrame from "./MessageFrame.svelte";
  import EngineAvatar from "./EngineAvatar.svelte";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import MessageContent from "./MessageContent.svelte";
  import MessageActions from "./MessageActions.svelte";
  import ReplyQuote from "./ReplyQuote.svelte";
  import AttachmentList from "./AttachmentList.svelte";
  import ChatUploads from "./ChatUploads.svelte";
  let {
    id,
    draft = $bindable(emptyRoomDraft()),
    onclose,
  }: { id: string; draft?: RoomDraft; onclose: () => void } = $props();
  const client = useQueryClient();
  const canRead = $derived($authStore.can("agent_messaging.reveal_content"));
  const canWrite = $derived($authStore.can("agent_messaging.manage"));
  const history = createQuery(
    () => roomHistoryOptions(id, canRead),
  );
  const candidates = createQuery(
    () => ({
      queryKey: ["agent-messaging", "chat-candidates"],
      queryFn: () =>
        api.get<{ addresses: AgentAddress[] }>(
          "/admin/agent-messaging/addresses",
        ),
      enabled: canWrite,
    }),
  );
  const room = $derived(history.data?.room);
  // Who is working: the agent snapshot the workspace already holds (same query key, no
  // extra fetch), by the server's rule. Unknown without it, never zero.
  const agents = createQuery(
    () => ({
      ...agentSessionsQueryOptions(),
      enabled: $authStore.can("agent_portal.read"),
    }),
  );
  const agentRows = $derived(agents.isError ? null : (agents.data?.sessions ?? null));
  const working = $derived(room ? roomWorkingMembers(room.members, agentRows) : null);
  const memberStates = $derived(
    new Map((room?.members ?? []).map((m) => [m.id, roomMemberState(m, agentRows, working)])),
  );
  // The server's working count (`view=live|history` directory rows, WA0) for when the
  // snapshot is unknown. Online and total come from the roster this view renders, by the
  // server's rule, so the header never disagrees with the members sheet.
  let listed = $state<Partial<RoomCountFields> | null>(null);
  $effect(() => {
    const roomId = id;
    const read = () => {
      listed = listedRoomRow(
        client.getQueriesData({ queryKey: roomKeys }).map(([, data]) => data),
        roomId,
      );
    };
    read();
    return client.getQueryCache().subscribe((event) => {
      if (event.query.queryKey[0] === roomKeys[0]) read();
    });
  });
  const counts = $derived(
    room
      ? roomCounts(
          { members: room.members, working_count: listed?.working_count },
          working,
        )
      : null,
  );
  const selfActor = $derived($authStore.user?.id != null ? `admin:${$authStore.user.id}` : null);
  // Reactions and pins (servers with migration 0119). A confirmed toggle result overrides
  // the last read until a read that began after the confirmation lands (see `settle`);
  // a read already in flight when the toggle committed must not take it back.
  let confirmedReactions = $state<Record<string, ReactionSummary[]>>({}),
    confirmedPins = $state<string[] | null>(null),
    annotating = $state<string | null>(null),
    pinsOpen = $state(false),
    pickerFor = $state<string | null>(null);
  async function settle() {
    // A new confirmation: an earlier failed settle no longer decides when the overrides go.
    clearAfter = null;
    // A read already in flight may predate the toggle: cancel it and read again. The
    // overrides go only once that newer read has landed; if it fails they stay.
    await client.cancelQueries({ queryKey: [...roomKeys, id, "history"] });
    const read = await client
      .fetchQuery({ ...roomHistoryOptions(id, true), staleTime: 0 })
      .catch(() => null);
    if (!read) {
      // Nothing older is in flight any more, so the next read that lands began
      // after the toggle and may replace the overrides.
      clearAfter = history.dataUpdatedAt;
      return;
    }
    const fresh = new Set(read.events.map((e) => e.id));
    confirmedPins = null;
    confirmedReactions = Object.fromEntries(
      Object.entries(confirmedReactions).filter(([eventId]) => !fresh.has(eventId)),
    );
  }
  // After a failed settle: the overrides go with the next history read instead.
  let clearAfter = $state<number | null>(null);
  $effect(() => {
    const landed = history.dataUpdatedAt;
    if (clearAfter === null || landed === clearAfter) return;
    clearAfter = null;
    confirmedPins = null;
    confirmedReactions = {};
  });
  const pinned = $derived(confirmedPins ?? history.data?.pinned ?? []);
  const annotationsSupported = $derived(Array.isArray(history.data?.pinned));
  const pins = createQuery(
    () => ({
      queryKey: [...roomKeys, id, "pins"],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get<{ room_id: string; pins: PinnedEntry[] }>(
          `${roomRoot}/${encodeURIComponent(id)}/pins`,
          { signal },
        ),
      enabled: canRead && pinsOpen,
    }),
  );
  let older = $state<RoomEvent[]>([]),
    before = $state<string | null | undefined>(undefined),
    busy = $state(false),
    loadingOlder = $state(false),
    error = $state(""),
    details = $state(false);

  let scroller = $state<HTMLDivElement>(),
    composer = $state<{ focus: () => void }>();
  let following = $state(true),
    missed = $state(0),
    lastId = "",
    restored = false;
  const events = $derived(
    [
      ...new Map(
        [...older, ...(history.data?.events ?? [])].map((e) => [e.id, e]),
      ).values(),
    ].sort(
      (a, b) =>
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    ),
  );
  const writable = $derived(
    canWrite && canRead && room?.status === "open" && !history.isError,
  );
  $effect(() => {
    const newest = events.at(-1)?.id;
    if (!newest || newest === lastId) return;
    lastId = newest;
    void tick().then(() => {
      if (!scroller) return;
      if (!restored) {
        scroller.scrollTop = draft.scrollTop ?? scroller.scrollHeight;
        restored = true;
        following =
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <
          60;
      } else if (following) scroller.scrollTop = scroller.scrollHeight;
      else missed++;
      if (following) markRead();
    });
  });
  function markRead() {
    const newest = events.at(-1);
    if (newest)
      void api
        .post(`${roomRoot}/seen`, { room_id: id, through: newest.created_at })
        .then(() =>
          client.invalidateQueries({ queryKey: roomKeys, exact: true }),
        )
        .catch(() => {});
  }
  function scroll() {
    if (!scroller) return;
    following =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    draft.scrollTop = scroller.scrollTop;
    if (following && missed) {
      missed = 0;
      markRead();
    }
  }
  function latest() {
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
      following = true;
      missed = 0;
      markRead();
    }
  }
  async function earlier() {
    if (loadingOlder) return;
    loadingOlder = true;
    error = "";
    const height = scroller?.scrollHeight ?? 0,
      top = scroller?.scrollTop ?? 0;
    try {
      const page = await api.post<RoomHistory>(`${roomRoot}/read`, {
        room_id: id,
        before: before === undefined ? history.data?.next_before : before,
      });
      older = [...page.events, ...older];
      before = page.next_before;
      await tick();
      if (scroller) scroller.scrollTop = top + scroller.scrollHeight - height;
    } catch (e) {
      error = String(e);
    } finally {
      loadingOlder = false;
    }
  }
  async function send() {
    const askAll = (draft.audience ?? "everyone") === "everyone";
    if ((!draft.text.trim() && !draft.uploads.length) || busy || !writable || (!draft.pending && draft.audience === "selected" && !draft.recipients.length) || draft.uploads.some((u) => u.state !== "ready"))
      return;
    draft.pending ??= {
      room_id: id,
      client_request_id: crypto.randomUUID(),
      content: draft.text,
      attachments: draft.uploads.map((u) => u.id),
      reply_to: draft.replyTo,
      recipients: draft.audience === "selected" ? draft.recipients : [],
      ask_all: askAll,
      ...(roomSendImmediate(draft) ? { delivery_timing: "immediate" as const } : {}),
    };
    busy = true;
    error = "";
    try {
      await api.post(`${roomRoot}/send`, draft.pending);
      draft = { ...emptyRoomDraft(), manageRequest: draft.manageRequest, immediate: draft.immediate };
      following = true;
      await client.invalidateQueries({ queryKey: roomKeys });
    } catch (e) {
      error = e instanceof Error ? e.message : "Message could not be confirmed";
    } finally {
      busy = false;
    }
  }
  function jump(eventId: string) {
    const element = document.getElementById(`room-event-${eventId}`);
    element?.scrollIntoView({ block: "center" });
    element?.focus({ preventScroll: true });
  }
  function reply(event: RoomEvent) {
    draft.replyTo = event.id;
    const member = room?.members.find(m => event.actor === `agent:${m.id}`);
    draft.audience = member ? "selected" : "everyone";
    draft.recipients = member ? [member.id] : [];
    composer?.focus();
  }
  /** Resolves true once the server confirmed the action. */
  async function manage(
    action: "invite" | "remove" | "close",
    addressId?: string,
  ): Promise<boolean> {
    if (busy || room?.workflow_managed || room?.workflow_run_id) return false;
    draft.manageRequest ??= {
      room_id: id,
      client_request_id: crypto.randomUUID(),
      action,
      address_id: addressId,
    };
    busy = true;
    error = "";
    try {
      await api.post(`${roomRoot}/manage`, draft.manageRequest);
      draft.manageRequest = null;
      await client.invalidateQueries({ queryKey: roomKeys });
      return true;
    } catch (e) {
      error =
        e instanceof Error ? e.message : "Operation could not be confirmed";
      return false;
    } finally {
      busy = false;
    }
  }
  const reactionsOf = (event: RoomEvent) =>
    confirmedReactions[event.id] ?? event.reactions ?? [];
  const pinnedPreview = $derived(events.find((e) => e.id === pinned[0])?.content ?? "");
  async function react(event: RoomEvent, emoji: string, on: boolean) {
    if (annotating || !writable) return;
    annotating = `${event.id}:${emoji}`;
    error = "";
    try {
      // Set semantics on the server: a retry after an unconfirmed response is harmless.
      const result = await api.post<{ reactions: ReactionSummary[] }>(
        `${roomRoot}/${encodeURIComponent(id)}/events/${encodeURIComponent(event.id)}/reactions`,
        { emoji, on, client_request_id: crypto.randomUUID() },
      );
      confirmedReactions = { ...confirmedReactions, [event.id]: result.reactions };
      pickerFor = null;
      await settle();
    } catch (e) {
      error = e instanceof Error ? e.message : "Reaction could not be confirmed";
    } finally {
      annotating = null;
    }
  }
  async function pin(eventId: string, on: boolean) {
    if (annotating || !writable) return;
    annotating = `${eventId}:pin`;
    error = "";
    try {
      const result = await api.post<{ pinned: string[] }>(
        `${roomRoot}/${encodeURIComponent(id)}/events/${encodeURIComponent(eventId)}/pin`,
        { on, client_request_id: crypto.randomUUID() },
      );
      confirmedPins = result.pinned;
      await Promise.all([
        client.invalidateQueries({ queryKey: [...roomKeys, id, "pins"] }),
        settle(),
      ]);
    } catch (e) {
      error = e instanceof Error ? e.message : "Pin could not be confirmed";
    } finally {
      annotating = null;
    }
  }
  async function jumpTo(eventId: string) {
    pinsOpen = false;
    await tick();
    const target = document.getElementById(`room-event-${eventId}`);
    if (target) {
      target.scrollIntoView({ block: "center" });
      target.focus({ preventScroll: true });
    } else
      error =
        "That message is older than the loaded history. Use Earlier messages to load it.";
  }
  onDestroy(() => {
    if (scroller) draft.scrollTop = scroller.scrollTop;
  });
</script>

<div class="flex h-full min-h-0 flex-col" aria-label="Shared conversation">
  <RoomHeader {room} {counts} membersOpen={details} onback={onclose} onmembers={() => (details = true)} />
  {#if room?.builtin}<p class="border-b bg-muted px-4 py-2 text-body-sm" data-builtin-group>Built-in group: every agent belongs to it. Only the operator posts here, to the agents online now; agents read it and do not reply.</p>{/if}
  {#if room?.workflow_run_id}<div class="flex flex-wrap items-center justify-between gap-2 border-b bg-muted px-4 py-2 text-body-sm"><p>{room.status === "closed" ? "Completed run group · retained history" : "Workflow run group · membership follows the run"}</p><a class="underline" href={resolve(`workflows/runs/${encodeURIComponent(room.workflow_run_id)}`)}>Run report and controls</a></div>{/if}
  {#if canRead && pinned.length}<div
      class="flex shrink-0 items-center gap-2 border-b px-4 py-1.5 text-body-sm"
    >
      <PinIcon class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <button
        type="button"
        class="min-h-8 min-w-0 flex-1 truncate text-left underline-offset-4 hover:underline focus-visible:underline pointer-coarse:min-h-11"
        aria-haspopup="dialog"
        onclick={() => (pinsOpen = true)}
        >{pinned.length} pinned {pinned.length === 1 ? "message" : "messages"}{#if pinnedPreview}<span
            class="text-muted-foreground"> · {pinnedPreview.slice(0, 80)}</span
          >{/if}</button
      >
    </div>{/if}
  <div class="relative flex min-h-0 flex-1">
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      {#if !canRead}<p class="p-6 text-body-sm">
          Reading this room requires message content access.
        </p>
      {:else if history.isPending}<div class="p-6">
          <StateBlock state="loading" rows={3} message="Loading conversation" />
        </div>
      {:else}
        {#if history.isError}<div class="border-b p-3">
            <StateBlock
              state="stale"
              cause={history.error}
              message="Could not refresh this conversation."
              description="Showing the last loaded messages; your draft is kept."
              onRetry={() => void history.refetch()}
            />
          </div>{/if}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (The named scroll region needs keyboard scrolling.) -->
        <div
          bind:this={scroller}
          onscroll={scroll}
          class="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6"
          role="region"
          aria-label="Conversation history"
          tabindex="0"
        >
          {#if before === undefined ? history.data?.next_before : before}<div
              class="mb-5 text-center"
            >
              <Button
                variant="ghost"
                size="sm"
                disabled={loadingOlder}
                onclick={earlier}>Earlier messages</Button
              >
            </div>{/if}
          {#if !events.length && !history.isError}<div
              class="mx-auto max-w-sm py-12 text-center"
            >
              <h3 class="text-body font-medium">No messages yet</h3>
              <p
                class="mt-2 text-body-sm leading-relaxed text-muted-foreground"
              >
                Write a message or share a file. Everyone is asked to answer unless you choose different recipients.
              </p>
            </div>{/if}
          <div class="mx-auto max-w-[75ch] space-y-4">
            {#each events as event, i (event.id)}
              {#if i === 0 || event.created_at.slice(0, 10) !== events[i - 1].created_at.slice(0, 10)}<p
                  class="py-2 text-center text-caption text-muted-foreground"
                >
                  {new Date(event.created_at).toLocaleDateString(undefined, {
                    dateStyle: "medium",
                  })}
                </p>{/if}
              {#if event.kind === "membership"}
                <details class="mx-auto max-w-[75ch] text-caption text-muted-foreground"><summary class="min-h-8 cursor-pointer py-2 pointer-coarse:min-h-11">Room update · {event.name}</summary><p class="whitespace-pre-wrap break-words">{event.content}</p></details>
              {:else}
              {@const speaker = room?.members.find((m) => m.id === roomActorMember(event.actor))?.engine}
              {#snippet avatar()}<EngineAvatar engine={speaker as Engine} size="xs" logo />{/snippet}
              <MessageFrame chat lead={speaker && speaker in ENGINE_META ? avatar : undefined} id={`room-event-${event.id}`} name={event.name} createdAt={event.created_at} operator={event.actor.startsWith("admin:")} mine={isOwnRoomActor(event.actor, selfActor)}>
                {#if pinned.includes(event.id)}<p class="mb-2 text-caption text-muted-foreground">Pinned</p>{/if}
                {#if event.reply_to}
                  {@const original = events.find(e => e.id === event.reply_to)}
                  <ReplyQuote name={original?.name} text={original?.content} onjump={original ? () => jump(original.id) : undefined} />
                {/if}
                <MessageContent text={event.content} />
                {#if event.attachments.length}<AttachmentList
                    session={`room:${id}`}
                    ids={event.attachments}
                  />{/if}
                {#if reactionsOf(event).length}<div
                    class="mt-2 flex flex-wrap gap-1.5"
                    role="group"
                    aria-label="Reactions"
                  >
                    {#each reactionsOf(event) as reaction (reaction.emoji)}<button
                        type="button"
                        class="inline-flex min-h-8 items-center gap-1 rounded border px-2 text-caption tabular-nums transition-colors pointer-coarse:min-h-11 {reaction.mine
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'bg-background text-muted-foreground hover:bg-muted'}"
                        aria-pressed={reaction.mine}
                        aria-label={reactionLabel(reaction)}
                        disabled={!writable || !!annotating}
                        onclick={() => react(event, reaction.emoji, !reaction.mine)}
                        ><span aria-hidden="true">{reaction.emoji}</span><span
                          aria-hidden="true">{reaction.count}</span
                        ></button
                      >{/each}
                  </div>{/if}
                {#snippet actions()}
                  {#if writable && event.kind === "chat"}<button type="button" class="min-h-8 underline-offset-4 hover:underline pointer-coarse:min-h-11" onclick={() => reply(event)}>Reply</button>{/if}
                  <MessageActions text={event.content}>
                  {#if writable && annotationsSupported && event.reactions}<Popover.Root
                      open={pickerFor === event.id}
                      onOpenChange={(open) => (pickerFor = open ? event.id : null)}
                      ><Popover.Trigger>
                        {#snippet child({ props })}<button
                            {...props}
                            type="button"
                            class="inline-flex min-h-8 items-center gap-1 underline-offset-4 hover:underline focus-visible:underline pointer-coarse:min-h-11"
                            disabled={!!annotating}
                            ><SmilePlus class="h-3.5 w-3.5" aria-hidden="true" />React</button
                          >{/snippet}
                      </Popover.Trigger>
                      <Popover.Content class="w-auto p-2" align="start">
                        <div
                          class="flex flex-wrap gap-1"
                          role="group"
                          aria-label="Choose a reaction"
                        >
                          {#each QUICK_REACTIONS as emoji (emoji)}<button
                              type="button"
                              class="grid h-9 w-9 place-content-center rounded text-body hover:bg-muted focus-visible:bg-muted pointer-coarse:h-11 pointer-coarse:w-11"
                              aria-label={`React with ${emoji}`}
                              aria-pressed={reactionsOf(event).some(
                                (r) => r.emoji === emoji && r.mine,
                              )}
                              disabled={!!annotating}
                              onclick={() =>
                                react(
                                  event,
                                  emoji,
                                  !reactionsOf(event).some(
                                    (r) => r.emoji === emoji && r.mine,
                                  ),
                                )}>{emoji}</button
                            >{/each}
                        </div>
                      </Popover.Content></Popover.Root
                    ><button
                      type="button"
                      class="min-h-8 underline-offset-4 hover:underline focus-visible:underline pointer-coarse:min-h-11"
                      disabled={!!annotating ||
                        (!pinned.includes(event.id) &&
                          pinned.length >= MAX_ROOM_PINS)}
                      title={!pinned.includes(event.id) &&
                      pinned.length >= MAX_ROOM_PINS
                        ? `A conversation keeps at most ${MAX_ROOM_PINS} pinned messages`
                        : undefined}
                      onclick={() => pin(event.id, !pinned.includes(event.id))}
                      >{pinned.includes(event.id) ? "Unpin" : "Pin"}</button
                    >{/if}
                  </MessageActions>
                  {#if isOwnRoomActor(event.actor, selfActor)}
                    {@const ask = roomAsk(event, events, room?.members ?? [], working)}
                    {#if ask}<RoomDeliverySummary {ask} />{/if}
                  {/if}
                {/snippet}
              </MessageFrame>
              {/if}
            {/each}
          </div>
        </div>
        <p class="sr-only" role="status">
          {missed
            ? `${missed} new messages. Use the New messages button to read them.`
            : ""}
        </p>
        {#if missed}<Button
            variant="outline"
            size="sm"
            class="mx-auto my-2"
            onclick={latest}>New messages ↓</Button
          >{/if}
        {#if error}<p
            role="alert"
            class="border-t px-4 py-2 text-body-sm text-destructive"
          >
            {error}
          </p>{/if}
        {#if canWrite && room?.builtin === "all"}
          <AnnouncementComposer bind:draft />
        {:else if canWrite && room}
          <RoomComposer
            bind:this={composer}
            bind:draft
            {id}
            {room}
            {events}
            states={memberStates}
            {writable}
            {busy}
            onsend={() => void send()}
          />
        {/if}
      {/if}
    </div>
    <RoomMembersSheet
      bind:open={details}
      {room}
      states={memberStates}
      {canWrite}
      {busy}
      retryAction={(draft.manageRequest?.action as "invite" | "remove" | "close" | undefined) ?? null}
      candidates={candidates.data?.addresses ?? []}
      onmanage={manage}
    />
  </div>
</div>
<Sheet.Root bind:open={pinsOpen}
  ><Sheet.Content class="w-full overflow-y-auto sm:max-w-sm"
    ><Sheet.Header
      ><Sheet.Title>Pinned messages</Sheet.Title><Sheet.Description
        >{room?.title ?? "Conversation"} · {pinned.length} of {MAX_ROOM_PINS}</Sheet.Description
      ></Sheet.Header
    >
    {#if pins.isPending}<StateBlock state="loading" rows={2} message="Loading pinned messages" />
    {:else if pins.isError}<StateBlock
        state="error"
        cause={pins.error}
        message="Pinned messages could not be loaded."
        onRetry={() => pins.refetch()}
        retryLabel="Retry pinned messages"
      />
    {:else if !pins.data?.pins.length}<StateBlock
        state="empty"
        message="No pinned messages"
        description="Pin a message from its actions to keep it here."
      />
    {:else}<ul class="divide-y">
        {#each pins.data.pins as entry (entry.event_id)}<li class="py-3">
            <p class="text-body-sm font-medium">
              {entry.event?.name ?? "Message no longer retained"}
            </p>
            {#if entry.event}<p
                class="mt-1 break-words text-body-sm text-muted-foreground"
              >
                {entry.event.snippet || (entry.event.attachments ? "Attachment" : "")}
              </p>
              <p class="mt-1 text-caption text-muted-foreground">
                <time
                  datetime={entry.event.created_at}
                  title={formatDateTime(entry.event.created_at)}
                  >{new Date(entry.event.created_at).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}</time
                >
              </p>{/if}
            <div class="mt-1 flex gap-3 text-caption">
              {#if entry.event}<button
                  type="button"
                  class="min-h-8 underline pointer-coarse:min-h-11"
                  onclick={() => jumpTo(entry.event_id)}>Show in conversation</button
                >{/if}
              {#if writable}<button
                  type="button"
                  class="min-h-8 underline pointer-coarse:min-h-11"
                  disabled={!!annotating}
                  onclick={() => pin(entry.event_id, false)}>Unpin</button
                >{/if}
            </div>
          </li>{/each}
      </ul>{/if}
    {#if error && pinsOpen}<p role="alert" class="mt-3 text-body-sm text-destructive">
        {error}
      </p>{/if}
  </Sheet.Content></Sheet.Root
>
