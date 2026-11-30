<script lang="ts">
  import { reactiveOptions } from '$lib/components/projects/reactive-options.svelte';
  import { createInfiniteQuery } from '@tanstack/svelte-query';
  import { goto } from '$app/navigation';
  import RoomConversation from '$lib/components/portal/RoomConversation.svelte';
  import NewRoom from '$lib/components/portal/NewRoom.svelte';
  import MessageSearch from '$lib/components/portal/MessageSearch.svelte';
  import { roomOptions, emptyRoomDraft, type RoomDraft } from '$lib/api/roomChats';
  import DraftGuard from "$lib/components/page/DraftGuard.svelte";
  import { tick, type Snippet } from "svelte";
  import { base } from "$app/paths";
  import { hostDaemonsQuery } from "$lib/api/hostDaemons";
  import { remoteForAgent } from "$lib/portal/remote-sessions";
  import { useQueryClient } from "@tanstack/svelte-query";
  import BotIcon from "@lucide/svelte/icons/bot";
  import PowerOffIcon from "@lucide/svelte/icons/power-off";
  import { page } from "$app/state";
  import RemoteSessions from "$lib/components/portal/RemoteSessions.svelte";
  import { Button } from "$lib/components/ui/button";
  import { EmptyState } from "$lib/components/ui/empty-state";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { authStore } from "$lib/stores/auth";
  import { formatTime } from "$lib/utils/format";
  import { wsStatus } from "$lib/stores/ws-status";
  import { clientClock } from "$lib/portal/clients";
  import { watchClientEvents, type ClientFeedState } from "$lib/portal/client-events";
  import { agentSessionKeys, agentSessionsQuery, type AgentSessionRow } from "$lib/api/agentSessions";
  import AgentDirectory from "./AgentDirectory.svelte";
  import type { ListFilter } from "./inbox-text";
  import { countNeedsOperator } from "$lib/agents/inbox";
  import DirectConversation from "./DirectConversation.svelte";
  import { createConversationState } from "./conversation-state.svelte";
  import { conversationGate } from "./conversation-gate";
  import { agentName } from "./session-text";

  type Props = {
    embedded?: boolean;
    sessionId?: string | null;
    spawnHost?: number;
    spawnOpen?: boolean;
    /** Directory filters, owned by the Agents page toolbar. */
    search?: string;
    engine?: "all" | "codex" | "claude" | "grok" | "kimi";
    /** "agents" or "remote" (daemon-launched sessions). */
    workspace?: "agents" | "remote";
    /** Open the "start remote session" dialog. */
    startRemote?: boolean;
    selectedId?: string | null;
    /** Show this agent's connection in the shared inspector. */
    oninspect?: (id: string) => void;
  };
  let {
    embedded = false,
    sessionId = null,
    spawnHost,
    spawnOpen = $bindable(false),
    search = $bindable(""),
    engine = $bindable("all"),
    workspace = $bindable("agents"),
    startRemote = $bindable(false),
    selectedId = $bindable(null),
    oninspect,
  }: Props = $props();
  const sessions = agentSessionsQuery();
  const client = useQueryClient();
  const canManage = $derived($authStore.can("agent_portal.manage"));
  const canReadTranscript = $derived($authStore.can("agent_portal.reveal_transcript"));
  const canRemoteManage = $derived($authStore.can("agent_messaging.manage"));
  // Current/Recent is a filter on the list, kept in the URL (INT-1, NAV-4).
  const list = $derived<ListFilter>(!embedded && page.url.searchParams.get('list') === 'recent' ? 'recent' : 'current');
  async function setList(value: ListFilter) {
    const url = new URL(page.url);
    if (value === 'recent') url.searchParams.set('list', 'recent'); else url.searchParams.delete('list');
    await goto(url, { keepFocus: true, noScroll: true });
  }
  const canReadRooms = $derived(!embedded && $authStore.can('agent_messaging.read'));
  // Current reads the server's live view (rooms with an online member); Recent its history view.
  const liveRooms = createInfiniteQuery(reactiveOptions(()=>roomOptions(canReadRooms, 'live')));
  const historyRooms = createInfiniteQuery(reactiveOptions(()=>roomOptions(canReadRooms && list === 'recent', 'history')));
  const roomData = $derived($liveRooms.data ? {enabled:$liveRooms.data.pages[0]?.enabled, rooms:$liveRooms.data.pages.flatMap(p=>p.rooms ?? []), has_more:$liveRooms.hasNextPage} : undefined);
  const roomList = (query: typeof $liveRooms) => ({
    rooms: query.data?.pages.flatMap(p => p.rooms ?? []) ?? [],
    enabled: Boolean(query.data?.pages[0]?.enabled),
    hasMore: query.hasNextPage,
    loading: query.isPending && query.fetchStatus !== 'idle',
    error: query.isError,
    fetchingMore: query.isFetchingNextPage,
  });
  const selectedRoom = $derived(embedded ? null : page.url.searchParams.get('room'));
  $effect(()=>{if(selectedRoom&&!roomDrafts[selectedRoom])roomDrafts[selectedRoom]=emptyRoomDraft();});
  let newRoomOpen = $state(false), messageSearchOpen = $state(false);
  let roomDrafts = $state<Record<string,RoomDraft>>({});
  async function selectRoom(id: string | null) {
    const previousRoom = selectedRoom;
    selectedId = null;
    const url = new URL(page.url); url.searchParams.delete('session');
    if(id) url.searchParams.set('room',id); else url.searchParams.delete('room');
    await goto(url,{keepFocus:true,noScroll:true});
    if(!id) await tick().then(()=>(document.getElementById(`room-${previousRoom}`) ?? document.getElementById('shared-room-heading'))?.focus({preventScroll:true}));
  }
  const daemonHosts = hostDaemonsQuery(() => canRemoteManage);
  let remoteId = $state<string | null>(null);
  const remoteRows = $derived(($daemonHosts.data?.hosts ?? []).flatMap(host => host.sessions));
  let handledLink = $state("");
  $effect(() => {
    if (embedded) return;
    const link = page.url.search;
    if (link === handledLink) return;
    const id = page.url.searchParams.get("session");
    if (id && ($sessions.isPending || (canRemoteManage && $daemonHosts.isPending))) return;
    const remote = page.url.searchParams.get("remote");
    if (canRemoteManage && (remote || page.url.searchParams.get("view") === "remote")) {
      workspace = "remote"; remoteId = remote;
    }
    handledLink = link;
    if (id) {
      selectedId = id;
      const match = remoteForAgent(($sessions.data?.sessions ?? []).find(row => row.id === id), remoteRows);
      if (match && canRemoteManage) { workspace = "remote"; remoteId = match.id; }
    } else if (workspace === "agents") {
      // Back to a URL without a session closes the conversation (NAV-4). Outside
      // this effect's flush, so the open conversation unmounts before its props clear.
      queueMicrotask(() => { if (!page.url.searchParams.has("session")) selectedId = null; });
    }
  });
  let embeddedSelection = $state<string | null | undefined>(undefined);
  $effect(() => {
    if (!embedded || !sessionId || embeddedSelection === sessionId || $sessions.isPending || (canRemoteManage && $daemonHosts.isPending)) return;
    embeddedSelection = sessionId;
    selectedId = sessionId;
    const match = remoteForAgent(($sessions.data?.sessions ?? []).find(row => row.id === sessionId), remoteRows);
    remoteId = match?.id ?? null;
    workspace = match && canRemoteManage ? "remote" : "agents";
  });
  $effect(() => { if (embedded && spawnOpen) { workspace = "remote"; startRemote = true; } });
  $effect(() => { if (embedded && !startRemote) spawnOpen = false; });
  let now = $state(Date.now());
  let detailHeading = $state<HTMLHeadingElement | null>(null);
  $effect(() => {
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const allRows = $derived($sessions.data?.sessions ?? []);
  const rows = $derived(allRows.filter(row => !canRemoteManage || !remoteForAgent(row, remoteRows)));
  const enabled = $derived($sessions.data?.enabled ?? true);
  const timings = $derived($sessions.data?.timings ?? {});
  const serverNow = $derived(clientClock($sessions.data, $sessions.dataUpdatedAt, now));
  const stale = $derived(Boolean($sessions.data) && $wsStatus !== "open");
  const selected = $derived(allRows.find((row) => row.id === selectedId) ?? null);
  // Staleness informs, it never blocks sending (INT-6): the server answers with a delivery or a refusal.
  const dataTime = $derived($sessions.dataUpdatedAt ? formatTime($sessions.dataUpdatedAt) : "");
  $effect(() => {
    if (!$sessions.data || !selectedId || allRows.some((row) => row.id === selectedId)) return;
    const gone = selectedId;
    selectedId = null;
    if (!embedded && page.url.searchParams.get('session') === gone) {
      const url = new URL(page.url); url.searchParams.delete('session');
      void goto(url, { replaceState: true, keepFocus: true, noScroll: true });
    }
  });

  const canSend = (target: AgentSessionRow) => {
    if (!canManage || !canReadTranscript || !enabled) return false;
    const gate = conversationGate(target, agentName(target));
    // An open question makes the send an answer, which needs the agent ready.
    return target.pending_prompt ? gate.canAnswer : gate.sendability !== "no";
  };
  const conversationState = createConversationState({
    canSend,
    actor: () => String($authStore.user?.id ?? ""),
  });
  const failedSends = $derived(Object.keys(conversationState.failedSends).map((id) => ({ sendId: id, conversation: id, errorCode: null, createdAt: null })));

  async function selectClient(id: string) {
    // Every selection is a history entry, so Back and reload keep it (NAV-4).
    if (!embedded && page.url.searchParams.get('session') !== id) {
      const url = new URL(page.url); url.searchParams.delete('room'); url.searchParams.set('session', id);
      await goto(url, { keepFocus: true, noScroll: true });
    }
    selectedId = id;
    conversationState.resetScroll();
    await tick();
    detailHeading?.focus({ preventScroll: true });
    detailHeading?.scrollIntoView({ block: "nearest" });
  }
  async function closeDetail() {
    const id = selectedId;
    selectedId = null;
    if (!embedded && page.url.searchParams.has('session')) {
      const url = new URL(page.url); url.searchParams.delete('session');
      await goto(url, { keepFocus: true, noScroll: true });
    }
    await tick();
    if (workspace === "remote") remoteId = null;
    if (id) document.getElementById(`client-${id}`)?.focus();
  }

  // The live feed follows the selection, not the mounted conversation, so a
  // retry from the status banner reaches it in either workspace.
  let feedState = $state<ClientFeedState | "idle">("idle");
  let feedRetry = $state(0);
  $effect(() => {
    const id = selectedId;
    feedRetry;
    if (!canReadTranscript || !id || !enabled) { feedState = "idle"; return; }
    try {
      return watchClientEvents({
        sessionId: id,
        status: (state) => (feedState = state),
        refresh: (timeline) => {
          void client.invalidateQueries({ queryKey: agentSessionKeys.list });
          if (timeline) void client.invalidateQueries({ queryKey: agentSessionKeys.events(id) });
        },
      });
    } catch {
      feedState = "reconnecting";
    }
  });

  function refresh() { void client.invalidateQueries({ queryKey: ["host-daemons"] }); void client.invalidateQueries({ queryKey: ["daemon-sessions"] }); void client.invalidateQueries({ queryKey: agentSessionKeys.all }); if (feedState === "reconnecting") feedRetry++; }
</script>
<DraftGuard preserveOnSamePath dirty={conversationState.dirty || Object.values(roomDrafts).some((draft) => draft.text.trim().length > 0 || draft.uploads.length > 0)} />

{#if canRemoteManage}
  <RemoteSessions active={workspace === "remote"} engineFilter={engine} hosts={$daemonHosts.data?.hosts ?? []} loading={$daemonHosts.isPending} error={$daemonHosts.error} stale={!$daemonHosts.dataUpdatedAt || $wsStatus !== "open"} agents={allRows} bind:selectedId={remoteId} bind:startOpen={startRemote} {refresh}
    onselect={(id) => { selectedId = id; }} fixedHost={embedded ? spawnHost : Number(page.url.searchParams.get("host")) || undefined} compact={embedded}>
    {#snippet conversation(id: string, controls: Snippet, live: boolean)}
      {#if selected?.id === id}{@render direct(controls, live)}{/if}
    {/snippet}
  </RemoteSessions>
{/if}

{#if embedded && workspace === "agents"}
  {#if selected}{@render direct()}{:else}<p class="p-4 text-body-sm text-muted-foreground">{$sessions.isPending ? "Loading conversation…" : "Session unavailable."}</p>{/if}
{:else if workspace === "agents"}
{#if $sessions.isPending && !$sessions.data && !roomData?.enabled}
  <div role="status" aria-label="Loading clients" class="space-y-2 lg:w-80">
    {#each Array(5) as _, i (i)}<div class="flex items-center gap-3"><Skeleton class="h-9 w-9 rounded-full" /><Skeleton class="h-9 flex-1 rounded-md" /></div>{/each}
  </div>
{:else if $sessions.isError && !$sessions.data && !roomData?.enabled}
  <div role="alert" class="rounded-md border border-destructive/30 bg-destructive/5 p-6">
    <h2 class="font-semibold">Clients could not be loaded</h2>
    <p class="mt-1 text-body-sm text-muted-foreground">{$sessions.error?.message ?? "The server is unreachable."}</p>
    <Button class="mt-4" variant="outline" onclick={refresh} disabled={$sessions.isFetching}>Retry clients</Button>
  </div>
{:else}
  {#if $sessions.isError || stale || (selected && feedState === "reconnecting")}
    <!-- One fixed strip, not a list item (INT-6): what is shown, and from when. Sending stays available. -->
    <div class="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-warning/30 bg-warning-muted px-4 py-2 text-body-sm text-warning-muted-foreground" data-staleness>
      <p class="min-w-0 font-medium">{$sessions.isError ? "Couldn't refresh" : "Reconnecting"}{dataTime ? ` · showing data from ${dataTime}` : ""}</p>
      <Button variant="outline" size="sm" onclick={refresh} disabled={$sessions.isFetching}>Retry</Button>
    </div>
  {/if}
  {#if !enabled && !roomData?.enabled}
    <EmptyState icon={PowerOffIcon} title="Agent sessions are off" description="Client registration is paused. Enable agent sessions in Fleet → Policies to record new sessions." />
    {#if canManage}<a class="text-body-sm text-primary underline" href={`${base}/settings#agents`}>Agent session settings</a>{/if}
  {:else if rows.length === 0 && !$authStore.can("agent_messaging.read")}
    <EmptyState icon={BotIcon} title="No recorded clients" description="A session appears when an agent registers its session. Clients that cannot reach the server may appear after reconnecting." />
  {:else}
    <div class="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] bg-card lg:grid-cols-[clamp(20rem,26vw,26rem)_minmax(0,1fr)]">
      <AgentDirectory
        sessions={rows}
        liveRooms={roomList($liveRooms)}
        historyRooms={roomList($historyRooms)}
        {failedSends}
        fresh={Boolean($sessions.data) && !$sessions.isError && $wsStatus === "open"}
        sessionsUnavailable={$sessions.isError && !$sessions.data}
        {list}
        onlist={setList}
        bind:search
        bind:engine
        now={serverNow}
        {timings}
        {selectedId}
        {selectedRoom}
        agentOpen={Boolean(selected)}
        anyNeeds={countNeedsOperator(allRows) > 0}
        sending={Object.values(conversationState.local).some((line) => line?.kind === "sending")}
        canReply={canSend}
        onanswer={(row, value) => conversationState.submit(row, value, true)}
        onselectclient={selectClient}
        onselectroom={selectRoom}
        onretryrooms={() => { void $liveRooms.refetch(); if (list === 'recent') void $historyRooms.refetch(); }}
        onmorerooms={() => list === 'recent' ? $historyRooms.fetchNextPage() : $liveRooms.fetchNextPage()}
        onsearchmessages={() => messageSearchOpen = true}
        onnewroom={() => newRoomOpen = true}
        onstart={canRemoteManage ? () => { workspace = "remote"; startRemote = true; } : undefined}
      />

      <section class="min-h-0 min-w-0 flex-col {selected || selectedRoom ? 'flex' : 'hidden lg:flex'}" aria-label="Client details">
        {#if selectedRoom && roomDrafts[selectedRoom]}
          {#key selectedRoom}<RoomConversation id={selectedRoom} bind:draft={roomDrafts[selectedRoom]} onclose={()=>selectRoom(null)}/>{/key}
        {:else if !selected}
          <div class="grid flex-1 place-content-center p-8 text-center"><BotIcon class="mx-auto h-8 w-8 text-muted-foreground/60" /><h2 class="mt-3 text-body-sm font-medium">Choose a conversation</h2><p class="mx-auto mt-1 max-w-xs text-caption leading-relaxed text-muted-foreground">Direct messages, shared rooms and conferences, together in one place.</p></div>
        {:else}
          {@render direct()}
        {/if}
      </section>
    </div>
  {/if}
{/if}

{/if}

{#snippet direct(remoteControls?: Snippet, remoteLive = false)}
  {#if selected}
    <DirectConversation
      agent={selected}
      now={serverNow}
      {timings}
      {enabled}
      {feedState}
      conversation={conversationState}
      {remoteControls}
      {remoteLive}
      bind:heading={detailHeading}
      {oninspect}
      onselect={selectClient}
      onclose={closeDetail}
    />
  {/if}
{/snippet}


{#if !embedded&&$authStore.can('agent_messaging.reveal_content')}<MessageSearch bind:open={messageSearchOpen} onroom={id=>selectRoom(id)} onclient={id=>selectClient(id)}/>{/if}
{#if !embedded&&canRemoteManage}<NewRoom bind:open={newRoomOpen} oncreated={id=>selectRoom(id)}/>{/if}
