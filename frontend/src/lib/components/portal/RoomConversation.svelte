<script lang="ts">
  /**
   * One room: who is there, its messages in groups per author, and the composer that fits it (questions to its
   * agents, or an announcement to All). Reactions and pins are sets on the server; a confirmed change shows at
   * once and gives way to the next read that began after it.
   */
  import { formatDateTime } from "#lib/utils/format.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { fade, fly } from "svelte/transition";
  import { resolve } from "$app/paths";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { tick, onDestroy } from "svelte";
  import ArrowDownIcon from "@lucide/svelte/icons/arrow-down";
  import BotIcon from "@lucide/svelte/icons/bot";
  import PinIcon from "@lucide/svelte/icons/pin";
  import PinOffIcon from "@lucide/svelte/icons/pin-off";
  import UserRoundIcon from "@lucide/svelte/icons/user-round";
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
  import { isEngine } from "#lib/constants/engines.ts";
  import MessageContent from "./MessageContent.svelte";
  import MessageActions from "./MessageActions.svelte";
  import ReplyQuote from "./ReplyQuote.svelte";
  import AttachmentList from "./AttachmentList.svelte";
  import DaySeparator from "./DaySeparator.svelte";
  import { dayKey, dayLabel } from "#lib/portal/grouping.ts";
  import { membershipLine, sameGroup } from "./room-groups";
  import { firstWords } from "#lib/components/agent-messaging/messaging-words.ts";
  import { IconAction } from "#lib/components/page/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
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
    pinsOpen = $state(false);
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

<div class="@container/room flex h-full min-h-0 flex-col" aria-label="Shared conversation">
  <RoomHeader {room} {counts} onback={onclose} onmembers={() => (details = true)} />
  {#if room?.workflow_run_id}<p class="flex shrink-0 flex-wrap items-center gap-x-2 border-b px-4 py-2 text-body-sm text-muted-foreground lg:px-5">{room.status === "closed" ? "Group of a finished run" : "Group of a workflow run · its members follow the run"}<a class="link" href={resolve(`workflows/runs/${encodeURIComponent(room.workflow_run_id)}`)}>Run report and controls</a></p>{/if}
  {#if canRead && pinned.length}
    <button type="button" class="flex min-h-10 shrink-0 items-center gap-2.5 border-b px-4 text-left text-body-sm outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11 lg:px-5" aria-haspopup="dialog" onclick={() => (pinsOpen = true)}>
      <PinIcon class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span class="min-w-0 truncate"><span class="font-medium">{pinned.length} pinned {pinned.length === 1 ? "message" : "messages"}</span>{#if pinnedPreview}<span class="text-muted-foreground">{` · ${firstWords(pinnedPreview, 80)}`}</span>{/if}</span>
    </button>
  {/if}
  {#if !canRead}
    <div class="grid flex-1 place-content-center px-6 text-center"><h3>Messages hidden</h3><p class="mt-1 text-body text-muted-foreground">Reading this room needs message content access.</p></div>
  {:else if history.isPending}
    <div class="flex-1 p-8"><StateBlock state="loading" rows={3} message="Loading conversation" /></div>
  {:else}
    {#if history.isError}<div class="border-b px-4 py-3 lg:px-5"><StateBlock state="stale" cause={history.error} message="Could not refresh this conversation." description="Showing the last loaded messages; your draft is kept." onRetry={() => void history.refetch()} /></div>{/if}
    <div class="relative min-h-0 flex-1">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The named scroll region needs keyboard scrolling.) -->
      <div
        bind:this={scroller}
        onscroll={scroll}
        class="@container/chat relative h-full overflow-y-auto overscroll-contain px-[min(1rem,5vw)] pb-6 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-6"
        role="region"
        aria-label="Conversation history"
        tabindex="0"
      >
        {#if before === undefined ? history.data?.next_before : before}<p class="pt-4 text-center"><Button variant="ghost" size="sm" disabled={loadingOlder} onclick={earlier}>Earlier messages</Button></p>{/if}
        {#if !events.length && !history.isError}
          <div class="grid h-full place-content-center text-center"><h3>No messages yet</h3>{#if writable && !room?.builtin}<p class="mt-1 text-body text-muted-foreground">Everyone here is asked to answer, unless you choose who.</p>{/if}</div>
        {/if}
        {#each events as event, i (event.id)}
          <div in:fly={{ y: 6, duration: motionMs(180) }}>
            {#if i === 0 || dayKey(event.created_at) !== dayKey(events[i - 1].created_at)}<DaySeparator label={dayLabel(event.created_at)} />{/if}
            {#if event.kind === "membership"}
              <p class="mx-auto mt-6 max-w-[75ch] break-words text-center text-body-sm text-muted-foreground" title={formatDateTime(event.created_at)}>{membershipLine(event)}</p>
            {:else}
              {@render message(event, i)}
            {/if}
          </div>
        {/each}
      </div>
      {#if !following}
        <button type="button" transition:fade={{ duration: motionMs(150) }} class="absolute bottom-3 left-1/2 inline-flex min-h-9 -translate-x-1/2 items-center gap-1.5 rounded-full bg-popover pl-3.5 pr-3 text-body-sm font-medium shadow-pop outline-hidden transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11" onclick={latest}>{missed ? "New messages" : "Latest"}<ArrowDownIcon class="h-3.5 w-3.5" aria-hidden="true" /></button>
      {/if}
    </div>
    <p class="sr-only" role="status">{missed ? `${missed} new messages. Use the New messages button to read them.` : ""}</p>
    <div class="shrink-0 px-[min(1rem,5vw)] pb-[max(0.25rem,env(safe-area-inset-bottom))] pt-2 sm:px-6"><div class="mx-auto max-w-[75ch]">
      {#if error}<p role="alert" class="pb-2 text-body-sm text-destructive">{error}</p>{/if}
      {#if canWrite && room?.builtin === "all"}<AnnouncementComposer bind:draft />
      {:else if canWrite && room}<RoomComposer bind:this={composer} bind:draft {id} {room} {events} states={memberStates} {writable} {busy} onsend={() => void send()} />{/if}
    </div></div>
  {/if}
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

{#snippet message(event: RoomEvent, i: number)}
  {@const speaker = room?.members.find((m) => m.id === roomActorMember(event.actor))?.engine}
  {@const mine = isOwnRoomActor(event.actor, selfActor)}
  {@const original = event.reply_to ? events.find((e) => e.id === event.reply_to) : undefined}
  {@const reactions = reactionsOf(event)}
  {@const ask = mine ? roomAsk(event, events, room?.members ?? [], working) : null}
  {@const pinnedHere = pinned.includes(event.id)}
  {@const pinsFull = !pinnedHere && pinned.length >= MAX_ROOM_PINS}
  {#snippet lead()}{#if speaker && isEngine(speaker)}<EngineAvatar engine={speaker} size="xs" logo />{:else}<span class="grid h-7 w-7 place-items-center rounded-full bg-secondary text-muted-foreground" aria-hidden="true">{#if speaker === "external"}<BotIcon class="h-4 w-4" />{:else}<UserRoundIcon class="h-4 w-4" />{/if}</span>{/if}{/snippet}
  {#snippet footer()}
    {#if reactions.length}
      <div class="flex flex-wrap gap-1.5 pt-0.5" role="group" aria-label="Reactions">
        {#each reactions as reaction (reaction.emoji)}
          <button type="button" class={cn("inline-flex min-h-7 items-center gap-1.5 rounded-full px-2.5 text-body-sm tabular-nums outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60", reaction.mine ? "bg-primary/15 text-foreground" : "bg-secondary text-muted-foreground hover:text-foreground")} aria-pressed={reaction.mine} aria-label={reactionLabel(reaction)} disabled={!writable || !!annotating} onclick={() => react(event, reaction.emoji, !reaction.mine)}><span aria-hidden="true">{reaction.emoji}</span><span aria-hidden="true">{reaction.count}</span></button>
        {/each}
      </div>
    {/if}
    {#if ask}<RoomDeliverySummary {ask} />{/if}
  {/snippet}
  {#snippet tools()}
    <MessageActions text={event.content} createdAt={event.created_at} onreply={writable && event.kind === "chat" ? () => reply(event) : undefined}>
      {#if writable && annotationsSupported && event.reactions}
        <div class="flex justify-between gap-0.5 px-1 pb-1" role="group" aria-label="React">
          {#each QUICK_REACTIONS as emoji (emoji)}
            {@const given = reactions.some((r) => r.emoji === emoji && r.mine)}
            <button type="button" class={cn("grid h-9 min-w-0 flex-1 place-content-center rounded-md text-body-lg outline-hidden transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60", given && "bg-accent")} aria-label={`React with ${emoji}`} aria-pressed={given} disabled={!!annotating} onclick={() => react(event, emoji, !given)}>{emoji}</button>
          {/each}
        </div>
        <button type="button" class="flex min-h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left outline-hidden transition-colors hover:bg-accent focus-visible:bg-accent disabled:opacity-60 pointer-coarse:min-h-11" disabled={!!annotating || pinsFull} title={pinsFull ? `A conversation keeps at most ${MAX_ROOM_PINS} pinned messages` : undefined} onclick={() => pin(event.id, !pinnedHere)}>{#if pinnedHere}<PinOffIcon class="h-4 w-4 text-muted-foreground" aria-hidden="true" />Unpin{:else}<PinIcon class="h-4 w-4 text-muted-foreground" aria-hidden="true" />Pin{/if}</button>
      {/if}
    </MessageActions>
  {/snippet}
  <MessageFrame chat named {mine} operator={event.actor.startsWith("admin:")} first={!sameGroup(events[i - 1], event)} last={!sameGroup(event, events[i + 1])} {lead} {tools}
    actions={reactions.length || ask ? footer : undefined} id={`room-event-${event.id}`} name={event.name} createdAt={event.created_at}>
    {#if pinnedHere}<p class="flex items-center gap-1 text-caption text-muted-foreground"><PinIcon class="h-3 w-3" aria-hidden="true" />Pinned</p>{/if}
    {#if event.reply_to}<ReplyQuote name={original?.name} text={original?.content} onjump={original ? () => jump(original.id) : undefined} />{/if}
    <MessageContent size="inherit" text={event.content} />
    {#if event.attachments.length}<AttachmentList session={`room:${id}`} ids={event.attachments} />{/if}
  </MessageFrame>
{/snippet}

<Sheet.Root bind:open={pinsOpen}>
  <Sheet.Content class="w-full overflow-y-auto sm:max-w-md">
    <Sheet.Header>
      <Sheet.Title>Pinned messages</Sheet.Title>
      <Sheet.Description>{room?.title ?? "Conversation"} · {pinned.length} of {MAX_ROOM_PINS}</Sheet.Description>
    </Sheet.Header>
    <div class="mt-4">
      {#if pins.isPending}<StateBlock state="loading" rows={2} message="Loading pinned messages" />
      {:else if pins.isError}<StateBlock state="error" cause={pins.error} message="Could not load the pinned messages" onRetry={() => pins.refetch()} retryLabel="Retry pinned messages" />
      {:else if !pins.data?.pins.length}<StateBlock state="empty" message="No pinned messages" />
      {:else}
        <ul class="-mx-3">
          {#each pins.data.pins as entry (entry.event_id)}
            <li class="relative flex items-start gap-2 rounded-lg px-3 py-2.5 transition-colors hover:bg-muted">
              <div class="min-w-0 flex-1">
                {#if entry.event}
                  <button type="button" class="text-left text-body font-medium outline-hidden after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring" aria-label={`Show the message from ${entry.event.name} in the conversation`} onclick={() => jumpTo(entry.event_id)}>{entry.event.name}</button>
                  <time class="ml-1.5 text-caption font-normal text-muted-foreground" datetime={entry.event.created_at} title={formatDateTime(entry.event.created_at)}>{new Date(entry.event.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>
                  <p class="line-clamp-4 break-words text-body-sm text-muted-foreground">{firstWords(entry.event.snippet, 400) || (entry.event.attachments ? "Attachment" : "")}</p>
                {:else}<p class="text-body text-muted-foreground">Message no longer kept</p>{/if}
              </div>
              {#if writable}<div class="row-actions relative z-10"><IconAction label="Unpin" side="left" disabled={!!annotating} onclick={() => pin(entry.event_id, false)}><PinOffIcon /></IconAction></div>{/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if error && pinsOpen}<p role="alert" class="mt-3 text-body-sm text-destructive">{error}</p>{/if}
    </div>
  </Sheet.Content>
</Sheet.Root>
