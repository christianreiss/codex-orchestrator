<script lang="ts">
  import UsersIcon from '@lucide/svelte/icons/users';
  import MessagesSquareIcon from '@lucide/svelte/icons/messages-square';
  import HashIcon from '@lucide/svelte/icons/hash';
  import PlusIcon from '@lucide/svelte/icons/plus';
  import SearchIcon from "@lucide/svelte/icons/search";
  import { matchingRooms, roomKindLabel, type ChatRoom } from '$lib/api/roomChats';
  import type { AgentSessionRow } from "$lib/api/agentSessions";
  import ConversationRow from "$lib/components/portal/ConversationRow.svelte";
  import { Input } from "$lib/components/ui/input";
  import { Button } from "$lib/components/ui/button";
  import { authStore } from "$lib/stores/auth";
  import { liveActivity } from "$lib/portal/activity";
  import { presenceView } from "$lib/portal/presence";
  import { listTime } from "$lib/portal/grouping";
  import { awaitsOperatorAnswer, roomHasActiveAgent, visibleClients } from "$lib/portal/clients";
  import type { PresenceTimings } from "$lib/portal/types";
  import { agentName, sessionPreview as preview } from "./session-text";

  type Props = {
    /** Direct sessions to list (daemon-launched ones are already removed). */
    sessions: AgentSessionRow[];
    /** Ids of online active agents, or null before the first list load. */
    onlineSessionIds: Set<string> | null;
    /** Loaded shared rooms; `enabled`/`hasMore` mirror the room list response. */
    rooms: ChatRoom[];
    roomsEnabled: boolean;
    roomsHasMore: boolean;
    roomsLoading: boolean;
    roomsError: boolean;
    roomsFetchingMore: boolean;
    /** "active" lists current conversations, "history" retained conferences only. */
    roomView: 'active' | 'history';
    search: string;
    engine: "all" | "codex" | "claude" | "grok" | "kimi";
    now: number;
    timings: PresenceTimings;
    selectedId: string | null;
    selectedRoom: string | null;
    /** A direct conversation is open (its detail pane carries `id="client-detail"`). */
    agentOpen: boolean;
    onselectclient: (id: string) => void;
    onselectroom: (id: string) => void;
    onretryrooms: () => void;
    onmorerooms: () => void;
    onsearchmessages: () => void;
    onnewroom: () => void;
  };
  let {
    sessions,
    onlineSessionIds,
    rooms,
    roomsEnabled,
    roomsHasMore,
    roomsLoading,
    roomsError,
    roomsFetchingMore,
    roomView = $bindable('active'),
    search = $bindable(""),
    engine = $bindable("all"),
    now,
    timings,
    selectedId,
    selectedRoom,
    agentOpen,
    onselectclient,
    onselectroom,
    onretryrooms,
    onmorerooms,
    onsearchmessages,
    onnewroom,
  }: Props = $props();

  const canRemoteManage = $derived($authStore.can("agent_messaging.manage"));
  const roomRows = $derived(matchingRooms(rooms.filter(room => roomView === 'history' || roomHasActiveAgent(room, onlineSessionIds)), search, engine));
  // History lists retained conferences only; direct chats are current chats.
  const visible = $derived(roomView === 'history' ? [] : visibleClients(sessions, { search, engine, filter: "active", sort: "status" }, now, timings));
  function resetFilters() { search = ""; engine = "all"; }
</script>

<section class="min-h-0 min-w-0 flex-col lg:border-r {agentOpen || selectedRoom ? 'hidden lg:flex' : 'flex'}" aria-label="Client directory">
  <div class="flex items-center justify-between border-b px-3 py-2 text-caption text-muted-foreground">
    <h2 id="shared-room-heading" tabindex="-1" class="font-medium text-foreground">{roomView === 'history' ? 'History' : 'Conversations'}</h2>
    <!-- A filter on this list, not a second view switch. -->
    <button type="button" class="ml-auto mr-1 rounded-full px-2.5 py-1 text-caption {roomView === 'history' ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'}" aria-pressed={roomView === 'history'} title="Show ended conferences and closed rooms" onclick={()=>roomView=roomView === 'history' ? 'active' : 'history'}>History</button>
    {#if $authStore.can('agent_messaging.reveal_content')}<Button variant="ghost" size="icon" class="h-8 w-8" aria-label="Search messages" aria-haspopup="dialog" onclick={onsearchmessages}><SearchIcon class="h-4 w-4"/></Button>{/if}
    {#if canRemoteManage}<Button variant="ghost" size="icon" class="h-8 w-8" aria-label="New conversation" onclick={onnewroom}><PlusIcon class="h-4 w-4"/></Button>{/if}
  </div>
  <div class="px-2 pt-2"><Input bind:value={search} aria-label="Find a client" placeholder="Find a conversation" /></div>
  <div class="min-h-0 flex-1 overflow-y-auto p-1.5">
    {#if roomView === 'active'}
    <h3 class="px-3 pb-1 pt-3 text-caption font-medium text-muted-foreground">Direct messages <span class="ml-1 tabular-nums">{visible.length}</span></h3>
    {#if !visible.length}
      <div class="px-3 py-3 text-caption text-muted-foreground">{#if search || engine !== "all"}<h3 class="font-medium">No clients match</h3><button type="button" class="mt-1 min-h-8 text-primary underline" onclick={resetFilters}>Clear filters</button>{:else}<p>No agents online.</p>{/if}</div>
    {:else}
      {#each visible as row (row.id)}{@render sessionRow(row)}{/each}
    {/if}
    {/if}
    {#if $authStore.can('agent_messaging.read')}
      {#if roomsLoading}<p role="status" class="p-3 text-caption text-muted-foreground">Loading shared conversations…</p>
      {:else if roomsError}<div role="alert" class="p-3 text-caption"><p>Shared conversations could not refresh.</p><Button variant="ghost" size="sm" onclick={onretryrooms}>Retry rooms</Button></div>
      {:else if !roomsEnabled}<p class="p-3 text-caption text-muted-foreground">Agent messaging is disabled.</p>{/if}
      {#each ['project','host','group','conference'] as kind}
        {@const kindRooms=roomRows.filter(r=>r.kind===kind)}
        {#if kindRooms.length}<h3 class="px-3 pb-1 pt-5 text-caption font-medium text-muted-foreground">{roomKindLabel(kind as ChatRoom['kind'])} <span class="ml-1 tabular-nums">{kindRooms.length}</span></h3>
          {#each kindRooms as room (room.id)}
            <button id={`room-${room.id}`} type="button" class="flex w-full items-start gap-3 rounded-md px-3 py-3 text-left transition-colors hover:bg-muted/60 {selectedRoom===room.id?'bg-muted':''}" aria-pressed={selectedRoom===room.id} onclick={()=>onselectroom(room.id)}>
              <span class="mt-0.5 grid h-9 w-9 shrink-0 place-content-center rounded-md border bg-background">{#if room.kind==='conference'}<MessagesSquareIcon class="h-4 w-4"/>{:else if room.kind==='group'}<UsersIcon class="h-4 w-4"/>{:else}<HashIcon class="h-4 w-4"/>{/if}</span>
              <span class="min-w-0 flex-1"><span class="flex items-baseline justify-between gap-2"><span class="min-w-0 truncate text-body-sm font-medium">{room.title}</span>{#if room.unread}<span class="shrink-0 rounded bg-primary px-1.5 text-caption text-primary-foreground" aria-label={`${room.unread} unread messages`}>{room.unread}</span>{/if}</span><span class="mt-0.5 block truncate text-caption text-muted-foreground">{room.members.slice(0,3).map(m=>m.name).join(', ')||'No participants'}{room.members.length>3?` +${room.members.length-3}`:''}</span><span class="mt-1 block text-caption text-muted-foreground">{room.status==='open'?`${room.members.length} participants`:room.status}{#if room.last_activity_at} · {listTime(room.last_activity_at,new Date(now))}{/if}</span></span>
            </button>
          {/each}
        {/if}
      {/each}
      {#if roomsEnabled&&!roomRows.length}<p class="p-3 text-caption text-muted-foreground">{search?'No shared conversations match.':'No shared conversations yet.'}</p>{/if}
      {#if roomsHasMore}<Button variant="ghost" size="sm" class="m-2" disabled={roomsFetchingMore} onclick={onmorerooms}>More conversations</Button>{/if}
    {/if}
  </div>
</section>

{#snippet sessionRow(row: AgentSessionRow)}
  {@const view = presenceView(row, now, timings)}
  {@const ended = view.presence === "ended"}
  {@const awaitingAnswer = awaitsOperatorAnswer(row, now, timings)}
  <ConversationRow
    id="client-{row.id}"
    engine={row.engine}
    presence={view.presence}
    title={agentName(row)}
    directory={row.cwd || "No directory reported"}
    status={view.label}
    activity={liveActivity(row, now)}
    logo
    time={listTime(row.last_event_at ?? row.started_at, new Date(now))}
    preview={preview(row, ended)}
    selected={row.id === selectedId}
    needsYou={awaitingAnswer}
    badge={awaitingAnswer ? { kind: "attention" } : null}
    aria-pressed={row.id === selectedId}
    aria-controls={agentOpen ? "client-detail" : undefined}
    onclick={() => onselectclient(row.id)}
  />
{/snippet}
