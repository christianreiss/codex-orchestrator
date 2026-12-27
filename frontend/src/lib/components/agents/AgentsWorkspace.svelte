<script lang="ts">
  /**
   * The Agents workspace: the list and, beside it from lg, the open conversation; on a phone one of both
   * (AGT-10). The selection, the filters and Recent live in the URL, so Back and reload keep them.
   */
  import type { Engine } from "../../constants/engines";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { createInfiniteQuery } from '@tanstack/svelte-query';
  import { goto } from '$app/navigation';
  import RoomConversation from '#lib/components/portal/RoomConversation.svelte';
  import NewRoom from '#lib/components/portal/NewRoom.svelte';
  import MessageSearch from '#lib/components/portal/MessageSearch.svelte';
  import ServerStream from './ServerStream.svelte';
  import { parseKind, roomFilterOf, showsAgents, type KindFilter } from '#lib/agents/kind-filter.ts';
  import { roomOptions, emptyRoomDraft, type RoomDraft } from '#lib/api/roomChats.ts';
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { tick, untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { MediaQuery } from "svelte/reactivity";
  import { readListCollapsed, writeListCollapsed } from "#lib/agents/list-collapsed.ts";
  import HistoryIcon from "@lucide/svelte/icons/history";
  import { page } from "$app/state";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { matchingAgents } from "#lib/agents/directory.ts";
  import { errorText } from "#lib/api/access-denied.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import { shownUrl } from "#lib/utils/url-filters.svelte.ts";
  import { GRACE_MS, updatesMissing, wsStatus } from "#lib/stores/ws-status.ts";
  import { showUpdatesMissing } from "#lib/components/page/shown-failures.svelte.ts";
  import AgentDirectory from "./AgentDirectory.svelte";
  import type { ListFilter } from "./inbox-text";
  import type { ListFacts } from "./agents-verdict";
  import { countNeedsOperator, needsOperatorListed, needsPaneText, type SendIssue } from "#lib/agents/inbox.ts";
  import { liveness } from "#lib/agents/liveness.ts";
  import DirectConversation from "./DirectConversation.svelte";
  import type { ConversationHost } from "./conversation-host.svelte";

  type Props = {
    /** What the page's verdict sentence needs beyond the session list: the same inputs as the list's calm rule (AGT-2). */
    facts?: ListFacts | null;
    /** The page's conversation host; its selection is this page's URL (`?session=`, `?remote=`). */
    host: ConversationHost;
    /** The list's search and engine, kept by the page: the Graph uses the same ones. */
    search?: string;
    engine?: "all" | Engine;
    /** Show this agent's connection in the shared inspector. */
    oninspect?: (id: string) => void;
    /** Open the Start agent sheet; absent when the operator may not start agents. */
    onstart?: () => void;
  };
  let { host, search = $bindable(""), engine = $bindable("all"), facts = $bindable(null), oninspect, onstart }: Props = $props();
  const sessions = $derived(host.sessions);
  // From lg the list can fold to an icon rail; a per-browser choice. Below lg it is always the full list.
  const wide = new MediaQuery("(min-width: 1024px)");
  const storage = typeof window === "undefined" ? null : window.localStorage;
  let collapsed = $state(readListCollapsed(storage));
  const rail = $derived(collapsed && wide.current);
  function toggleList() {
    collapsed = !collapsed;
    writeListCollapsed(storage, collapsed);
  }
  const conversationState = $derived(host.conversation);
  const canManage = $derived(host.canManage);
  // Whether Recent is open at the end of the list, kept in the URL (INT-1).
  const list = $derived<ListFilter>(page.url.searchParams.get('list') === 'recent' ? 'recent' : 'current');
  async function setList(value: ListFilter) {
    const url = shownUrl();
    if (value === 'recent') url.searchParams.set('list', 'recent'); else url.searchParams.delete('list');
    await goto(url, { reset: false });
  }
  // The kind filter (All · Agents · Groups · Projects · Server) is a filter on the one list, kept in the URL too.
  const kind = $derived<KindFilter>(parseKind(page.url.searchParams.get('kind')));
  async function setKind(value: KindFilter) {
    const url = shownUrl();
    if (value === 'all') url.searchParams.delete('kind'); else url.searchParams.set('kind', value);
    await goto(url, { reset: false });
  }
  const canReadRooms = $derived($authStore.can('agent_messaging.read'));
  // The list reads the server's live view (rooms with an online member); Recent, once open, its history view.
  const liveRooms = createInfiniteQuery(()=>roomOptions(canReadRooms, 'live'));
  const historyRooms = createInfiniteQuery(()=>roomOptions(canReadRooms && list === 'recent', 'history'));
  // Groups and Projects page their own rooms (the server filters before paging, so a page is never empty
  // behind another kind's rooms); Recent Groups lists every group that is not live, idle ones included.
  const roomFilter = $derived(roomFilterOf(kind));
  const kindLive = createInfiniteQuery(()=>roomOptions(canReadRooms && roomFilter !== undefined, 'live', roomFilter));
  const kindRecent = createInfiniteQuery(()=>roomOptions(canReadRooms && roomFilter !== undefined && list === 'recent', kind === 'groups' ? 'all' : 'history', roomFilter));
  const roomData = $derived(liveRooms.data ? {enabled:liveRooms.data.pages[0]?.enabled, rooms:liveRooms.data.pages.flatMap(p=>p.rooms ?? []), has_more:liveRooms.hasNextPage} : undefined);
  const roomList = (query: typeof liveRooms, without?: ReadonlySet<string>) => ({
    rooms: query.data?.pages.flatMap(p => p.rooms ?? []).filter(room => !without?.has(room.id)) ?? [],
    enabled: Boolean(query.data?.pages[0]?.enabled),
    hasMore: query.hasNextPage,
    loading: query.isPending && query.fetchStatus !== 'idle',
    error: query.isError,
    fetchingMore: query.isFetchingNextPage,
  });
  const kindRooms = $derived(roomFilter ? kindLive : liveRooms);
  const kindHistory = $derived(roomFilter ? kindRecent : historyRooms);
  const liveIds = $derived<ReadonlySet<string>>(new Set(kindLive.data?.pages.flatMap(p => p.rooms ?? []).map(room => room.id) ?? []));
  const selectedRoom = $derived(page.url.searchParams.get('room'));
  // The read-only Server stream is the pane of the Server kind (`?stream=server`).
  const streamOpen = $derived(page.url.searchParams.get('stream') === 'server');
  async function selectStream(open: boolean) {
    const url = shownUrl();
    for (const name of ['room', 'session', 'remote']) url.searchParams.delete(name);
    if (open) url.searchParams.set('stream', 'server'); else url.searchParams.delete('stream');
    await goto(url, { reset: false });
    if (!open) await tick().then(() => (document.getElementById('server-stream-row') ?? document.getElementById('shared-room-heading'))?.focus({ preventScroll: true }));
  }
  $effect(()=>{if(selectedRoom&&!roomDrafts[selectedRoom])roomDrafts[selectedRoom]=emptyRoomDraft();});
  let newRoomOpen = $state(false), messageSearchOpen = $state(false), messageQuery = $state('');
  let roomDrafts = $state<Record<string,RoomDraft>>({});
  async function selectRoom(id: string | null) {
    const previousRoom = selectedRoom;
    const url = shownUrl(); url.searchParams.delete('session'); url.searchParams.delete('remote'); url.searchParams.delete('stream');
    if(id) url.searchParams.set('room',id); else url.searchParams.delete('room');
    await goto(url,{ reset: false });
    if(!id) await tick().then(()=>(document.getElementById(`room-${previousRoom}`) ?? document.getElementById('shared-room-heading'))?.focus({preventScroll:true}));
  }
  let detailHeading = $state<HTMLHeadingElement | null>(null);
  const rows = $derived(host.join.rows);
  const enabled = $derived(host.enabled);
  // The selection is the URL (NAV-4): nothing here writes it from an effect.
  const selected = $derived(host.selected);
  // Staleness informs, it never blocks sending (INT-6): the server answers with a delivery or a refusal.
  const dataTime = $derived(sessions.dataUpdatedAt ? formatTime(sessions.dataUpdatedAt) : "");
  // The open conversation has a feed of its own. A quick reconnect settles within the grace period and moves nothing.
  const feedDown = $derived(Boolean(selected) && host.feedState === "reconnecting");
  let feedLost = $state(false);
  $effect(() => {
    if (!feedDown) { feedLost = false; return; }
    const timer = setTimeout(() => (feedLost = true), GRACE_MS);
    return () => clearTimeout(timer);
  });
  const staleness = $derived(sessions.isError ? "Couldn't refresh" : sessions.data && $updatesMissing && $wsStatus === "disabled" ? "Updates paused" : (sessions.data && $updatesMissing) || feedLost ? "Reconnecting" : null);
  $effect(() => { if (staleness) return untrack(showUpdatesMissing); });
  // This browser's last send per conversation, when it did not go through: refused for good, or its response was lost (AGENTS-07).
  const sendIssues = $derived(Object.fromEntries(Object.entries(conversationState.local).flatMap(([id, line]): [string, SendIssue][] =>
    line?.kind === "not_sent" ? [[id, "not_sent"]] : line?.kind === "unconfirmed" ? [[id, "not_confirmed"]] : [])));
  $effect(() => {
    const issues = Object.values(sendIssues);
    facts = { roomsFailed: canReadRooms && liveRooms.isError, notSent: issues.filter((issue) => issue === "not_sent").length, notConfirmed: issues.filter((issue) => issue === "not_confirmed").length, current: Boolean(sessions.data) && !sessions.isError && $wsStatus === "open" };
  });

  /** A daemon conversation is addressed by its daemon session (`?remote=`), so it survives a rebinding of its Portal session. */
  function linkFor(id: string) {
    const row = rows.find((candidate) => candidate.id === id);
    const remote = row ? host.link(row)?.remote.id : undefined;
    return remote ? { key: 'remote', value: remote } : { key: 'session', value: id };
  }
  async function selectClient(id: string) {
    // Every selection is a history entry, so Back and reload keep it (NAV-4).
    const { key, value } = linkFor(id);
    if (page.url.searchParams.get(key) !== value) {
      const url = shownUrl();
      for (const name of ['room', 'session', 'remote', 'stream']) url.searchParams.delete(name);
      url.searchParams.set(key, value);
      await goto(url, { reset: false });
    }
    conversationState.resetScroll();
    await tick();
    detailHeading?.focus({ preventScroll: true });
    detailHeading?.scrollIntoView({ block: "nearest" });
  }
  async function closeDetail() {
    const id = selected?.id ?? null;
    if (page.url.searchParams.has('session') || page.url.searchParams.has('remote')) {
      const url = shownUrl(); url.searchParams.delete('session'); url.searchParams.delete('remote');
      await goto(url, { reset: false });
    }
    await tick();
    if (id) document.getElementById(`client-${id}`)?.focus();
  }
  // The badge's rule over the server's rows (AGENTS-05): nothing while agent sessions are off.
  const needCount = $derived(enabled ? countNeedsOperator(sessions.data?.sessions ?? []) : 0);
  // The ones the list shows under its filters. Unfiltered, the pane never blames a filter
  // (an earlier run folded into its daemon conversation is counted by the badge but not listed apart).
  const narrowed = $derived(Boolean(search.trim()) || engine !== "all");
  const shownNeeds = $derived(!enabled || !showsAgents(kind) ? 0 : narrowed ? matchingAgents(rows, search, engine).filter(needsOperatorListed).length : needCount);

  /** Nobody to talk to: the list says so, so the pane beside it does not ask to choose somebody. */
  const nobody = $derived(!needCount && !roomData?.rooms.some((room) => (room.online_count ?? 0) > 0) && !rows.some((row) => ["live", "sleeping"].includes(liveness(row, host.link(row)))));

  /*
   * AGT-10, from lg (1024 px): when the page opens with nothing selected, the first Needs-you
   * agent opens beside the list. It replaces the history entry, keeps focus and scroll where they
   * are, and is decided once per visit: closing the conversation never reopens it.
   */
  let autoOpenSettled = false;
  const SELECTION = ['session', 'remote', 'room', 'stream'];
  function autoOpen(id: string) {
    if (autoOpenSettled) return;
    autoOpenSettled = true;
    if (SELECTION.some((key) => page.url.searchParams.has(key))) return;
    if (!window.matchMedia('(min-width: 1024px)').matches) return;
    const { key, value } = linkFor(id);
    const url = shownUrl();
    url.searchParams.set(key, value);
    void goto(url, { replace: true, reset: false });
  }
  // A first read with nothing waiting settles it too, so a question arriving later never pulls the view.
  $effect(() => { if (sessions.data && needCount === 0) autoOpenSettled = true; });
  $effect(() => { if (SELECTION.some((key) => page.url.searchParams.has(key))) autoOpenSettled = true; });

  /** The page's own gutter, for what stands above the two columns. */
  const GUTTER = "px-[min(1rem,5vw)] md:px-6 lg:px-8";
  const COLUMNS = "lg:grid-cols-[clamp(min(20rem,45%),26vw,26rem)_minmax(0,1fr)]";
</script>
<DraftGuard preserveOnSamePath dirty={conversationState.dirty || Object.values(roomDrafts).some((draft) => draft.text.trim().length > 0 || draft.uploads.length > 0)} />

{#if sessions.isPending && !sessions.data && !roomData?.enabled}
  <div class="grid min-h-0 flex-1 {COLUMNS}">
    <div role="status" aria-label="Loading conversations" class="min-w-0 space-y-1 px-[min(1rem,5vw)] pt-4 md:px-6 lg:border-r lg:pl-8 lg:pr-5">
      <Skeleton class="mb-5 h-9 w-full rounded-md" />
      {#each ["w-32", "w-24", "w-40", "w-28", "w-36"] as width (width)}<div class="flex h-14 items-center gap-3"><Skeleton class="h-9 w-9 shrink-0 rounded-full" /><div class="min-w-0 flex-1 space-y-2"><Skeleton class="h-3 {width}" /><Skeleton class="h-3 w-4/5" /></div></div>{/each}
    </div>
  </div>
{:else if sessions.isError && !sessions.data && !roomData?.enabled}
  <!-- INT-7: a 403 renders as "No access" naming the capability, without a Retry that cannot succeed (AGENTS-16). -->
  <div class="{GUTTER} py-5"><StateBlock state="error" cause={sessions.error} message={`Could not load the conversations: ${errorText(sessions.error) ?? "the server is unreachable."}`} onRetry={() => host.refresh()} busy={sessions.isFetching} /></div>
{:else}
  {#if staleness}
    <!-- One quiet strip (INT-6): what is shown, and from when. It heals by itself, and sending stays available. -->
    <div class="flex shrink-0 flex-wrap items-center gap-x-3 border-b bg-muted py-1 text-body-sm text-muted-foreground {GUTTER}" data-staleness>
      <HistoryIcon class="h-4 w-4 shrink-0" aria-hidden="true" />
      <p class="min-w-0">{staleness}{dataTime ? ` · showing data from ${dataTime}` : ""}</p>
      <Button variant="ghost" size="sm" class="-ml-1.5 text-foreground" onclick={() => host.refresh()} disabled={sessions.isFetching}>{staleness === "Updates paused" ? "Refresh" : "Retry"}</Button>
    </div>
  {/if}
  {#if !enabled && !roomData?.enabled}
    <StateBlock state="disabled" message="Agent sessions are off" description="Turn on Agent sessions in Settings → Agents." action={canManage ? sessionSettings : undefined} />
  {:else if rows.length === 0 && !$authStore.can("agent_messaging.read")}
    <StateBlock state="empty" message="No conversations yet" description="One appears as soon as an agent starts." />
  {:else}
    {#if !enabled}
      <!-- Rooms stay on while agent sessions are off: said once, above the list (AGENTS-05e, AGENTS-18). -->
      <p class="shrink-0 border-b bg-muted py-2 text-body-sm text-muted-foreground {GUTTER}" data-sessions-off>Agent sessions are off. Turn on Agent sessions in Settings → Agents.{#if canManage}{" "}{@render sessionSettings()}{/if}</p>
    {/if}
    <div class={cn("grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] transition-[grid-template-columns] duration-200 ease-operator", rail ? "lg:grid-cols-[5rem_minmax(0,1fr)]" : COLUMNS)}>
      <AgentDirectory
        {rail}
        ontoggle={toggleList}
        sessions={rows}
        daemonLinks={host.join.links}
        unread={host.unread}
        liveRooms={roomList(kindRooms)}
        historyRooms={roomList(kindHistory, kind === 'groups' ? liveIds : undefined)}
        {sendIssues}
        fresh={Boolean(sessions.data) && !sessions.isError && $wsStatus === "open"}
        sessionsUnavailable={sessions.isError && !sessions.data}
        {list}
        onlist={setList}
        {kind}
        onkind={setKind}
        {streamOpen}
        onselectstream={() => selectStream(true)}
        bind:search
        bind:engine
        now={host.now}
        selectedId={selected?.id ?? null}
        {selectedRoom}
        agentOpen={Boolean(host.selectedId)}
        sessionsEnabled={enabled}
        needsTotal={needCount}
        sending={conversationState.sending}
        canReply={(row) => host.canSend(row)}
        onanswer={(row, value) => conversationState.submit(row, value, true)}
        onselectclient={selectClient}
        onselectroom={selectRoom}
        onretryrooms={() => { void kindRooms.refetch(); if (list === 'recent') void kindHistory.refetch(); }}
        onmorerooms={(from) => (from === 'recent' ? kindHistory : kindRooms).fetchNextPage()}
        onsearchmessages={(text) => { messageQuery = text; messageSearchOpen = true; }}
        onnewroom={() => newRoomOpen = true}
        onautoopen={autoOpen}
        {onstart}
      />

      <section class="min-h-0 min-w-0 flex-col {host.selectedId || selectedRoom || streamOpen ? 'flex' : 'hidden lg:flex'}" aria-label="Conversation view">
        {#if streamOpen}
          <ServerStream onclose={() => selectStream(false)} />
        {:else if selectedRoom && roomDrafts[selectedRoom]}
          {#key selectedRoom}<RoomConversation id={selectedRoom} bind:draft={roomDrafts[selectedRoom]} onclose={()=>selectRoom(null)}/>{/key}
        {:else if selected && host.shown}
          <DirectConversation
            agent={host.shown}
            daemon={host.link(host.shown)}
            canRemoteManage={host.canRemoteManage}
            now={host.now}
            {enabled}
            feedState={host.feedState}
            conversation={conversationState}
            bind:heading={detailHeading}
            {oninspect}
            onselect={selectClient}
            onclose={closeDetail}
          />
        {:else if host.missing}
          <div class="grid flex-1 place-content-center" role="status"><StateBlock state="empty" message="This conversation is no longer listed" description="It ended a while ago, or the link is wrong." action={backToList} /></div>
        {:else if host.selectedId}
          <div class="flex-1 p-8"><StateBlock state="loading" rows={3} message="Loading conversation" /></div>
        {:else}
          <div class="grid flex-1 place-content-center"><StateBlock state="empty" message={nobody ? "Conversations open here" : "Choose a conversation"} description={shownNeeds >= needCount ? needsPaneText(needCount) || undefined : undefined} /></div>
        {/if}
      </section>
    </div>
  {/if}
{/if}

{#snippet sessionSettings()}<a class="link" href={resolve("settings#agent-sessions")}>Agent session settings</a>{/snippet}
{#snippet backToList()}<Button variant="outline" onclick={closeDetail}>Back to the list</Button>{/snippet}

{#if $authStore.can('agent_messaging.reveal_content')}<MessageSearch bind:open={messageSearchOpen} query={messageQuery} onroom={id=>selectRoom(id)} onclient={id=>selectClient(id)}/>{/if}
{#if $authStore.can('agent_messaging.manage')}<NewRoom bind:open={newRoomOpen} oncreated={id=>selectRoom(id)}/>{/if}
