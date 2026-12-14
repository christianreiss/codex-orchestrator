<script lang="ts">
  import type { Engine } from "../../constants/engines";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  /**
   * The Agents list (AGT-1, Direction B: inbox parity with Android): three tabs with counts,
   * Needs you · Agents · Rooms. Needs you holds what waits on the operator; Agents and Rooms
   * show Working and Ready under Current, and offline and ended conversations and closed rooms
   * under Recent (a filter, `list=recent`). Sleeping conversations stay in Current (Ready): a
   * message wakes them. The tab is in the URL (`tab=`); without one the list opens on Needs you
   * when it has rows at the first read, else on Agents, and never switches under the reader.
   * Sections, order and the listing rule come from the inbox model; this component lays them
   * out and handles inline answers.
   */
  import { tick } from "svelte";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SearchIcon from "@lucide/svelte/icons/search";
  import BotIcon from "@lucide/svelte/icons/bot";
  import SlidersHorizontal from "@lucide/svelte/icons/sliders-horizontal";
  import * as Tabs from "#lib/components/ui/tabs/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { matchingRooms, type ChatRoom } from "#lib/api/roomChats.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import SegmentedControl from "#lib/components/page/SegmentedControl.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { matchingAgents } from "#lib/agents/directory.ts";
  import InboxRow from "./InboxRow.svelte";
  import InboxSection from "./InboxSection.svelte";
  import type { AgentTab, ListFilter } from "./inbox-text";
  import { buildInbox, type AgentNeed, type AgentRow, type FailedSendInfo, type InboxEntry, type InlineChoice } from "#lib/agents/inbox.ts";
  import { agentState, workingSince } from "#lib/agents/liveness.ts";
  import type { DaemonLink } from "#lib/agents/daemon.ts";
  import { roomWorkingMembers } from "#lib/agents/room-delivery.ts";
  import { term } from "#lib/agents/vocabulary.ts";

  /** An inline answer in flight or refused, for one prompt: a newer question never shows an older failure. */
  type Answer = { prompt: string | undefined; state: "sending" } | { prompt: string | undefined; state: "failed"; message: string };
  type RoomList = { rooms: ChatRoom[]; enabled: boolean; hasMore: boolean; loading: boolean; error: boolean; fetchingMore: boolean };

  type Props = {
    /** The rows to list: direct sessions and daemon conversations (`joinDaemon`). */
    sessions: AgentSessionRow[];
    /** Daemon link per row id, from the same join the conversation uses. */
    daemonLinks: ReadonlyMap<string, DaemonLink>;
    /** Local unread replies per session id (PLAN §6 decision 6). */
    unread: Readonly<Record<string, number>>;
    /** Rooms from `view=live` (Current) and `view=history` (Recent). */
    liveRooms: RoomList;
    historyRooms: RoomList;
    /** Sends whose outcome the server never confirmed, per session id. */
    failedSends: FailedSendInfo[];
    /** The agent list is a current read over an open live link ("Nothing needs you" may show). */
    fresh: boolean;
    /** Some listed agent needs the operator, filtered out or not (the workspace counts all rows). */
    anyNeeds: boolean;
    /** A direct send or answer is in flight; inline answers wait for it. */
    sending: boolean;
    /** The agent list failed to load and nothing is known. */
    sessionsUnavailable: boolean;
    list: ListFilter;
    onlist: (value: ListFilter) => void;
    /** The tab named in the URL, or null for the default. */
    tab: AgentTab | null;
    ontab: (value: AgentTab) => void;
    search: string;
    engine: "all" | Engine;
    now: number;
    selectedId: string | null;
    selectedRoom: string | null;
    /** A direct conversation is open (its detail pane carries `id="client-detail"`). */
    agentOpen: boolean;
    /** The operator may answer this agent from the list now. */
    canReply: (row: AgentSessionRow) => boolean;
    onanswer: (row: AgentSessionRow, value: string) => Promise<boolean>;
    onselectclient: (id: string) => void;
    onselectroom: (id: string) => void;
    onretryrooms: () => void;
    onmorerooms: () => void;
    onsearchmessages: () => void;
    onnewroom: () => void;
    /** Open the Start agent sheet; absent when the operator may not start agents. */
    onstart?: () => void;
  };
  let {
    sessions, daemonLinks, unread, liveRooms, historyRooms, failedSends, fresh, sessionsUnavailable,
    anyNeeds, sending, list, onlist, tab, ontab, search = $bindable(""), engine = $bindable("all"),
    now, selectedId, selectedRoom, agentOpen, canReply, onanswer,
    onselectclient, onselectroom, onretryrooms, onmorerooms, onsearchmessages, onnewroom, onstart,
  }: Props = $props();

  const canReadRooms = $derived($authStore.can("agent_messaging.read"));
  const reveal = $derived($authStore.can("agent_portal.reveal_transcript"));
  const filtered = $derived(Boolean(search.trim()) || engine !== "all");
  const agents = $derived(matchingAgents(sessions, search, engine));
  // Working members from the agent snapshot win over the server's working_count (room-delivery rules).
  const roomActivity = $derived(Object.fromEntries([...liveRooms.rooms, ...historyRooms.rooms].flatMap((room) => {
    const working = roomWorkingMembers(room.members, sessionsUnavailable ? null : sessions);
    return working ? [[room.id, working.size]] : [];
  })));
  const inbox = $derived(buildInbox({
    agents,
    rooms: matchingRooms(liveRooms.rooms, search, engine),
    historyRooms: list === "recent" ? matchingRooms(historyRooms.rooms, search, engine) : [],
    failedSends,
    roomActivity,
    daemonLinks,
    unreadAgents: unread,
    now,
  }));
  const byId = $derived(new Map(sessions.map((row) => [row.id, row])));
  const current = $derived(inbox.needsYou.length + inbox.working.length + inbox.ready.length);
  const rooms = $derived(list === "recent" ? historyRooms : liveRooms);
  // Tabs (AGT-1): counts over what the tab lists; a list that could not be read has no count.
  const ofType = <K extends "agent" | "room">(entries: InboxEntry[], type: K) => entries.filter((entry) => entry.type === type);
  const scope = $derived(list === "recent" ? inbox.recent : [...inbox.working, ...inbox.ready]);
  const counts = $derived({
    needs: sessionsUnavailable ? null : inbox.needsYou.length,
    agents: sessionsUnavailable ? null : ofType(scope, "agent").length,
    rooms: rooms.error || rooms.loading ? null : ofType(scope, "room").length,
  });
  // The default is settled once, at the first read, so a row arriving later never moves the reader.
  let settled = $state<AgentTab | null>(null);
  $effect(() => {
    if (settled !== null) return;
    // An opened conversation picks the tab that lists it; then the first read decides.
    if (selectedRoom) settled = "rooms";
    else if (selectedId && sessions.length > 0) settled = inbox.needsYou.some((item) => item.type === "agent" && item.agent.id === selectedId) ? "needs" : "agents";
    else if (fresh || sessionsUnavailable || sessions.length > 0) settled = inbox.needsYou.length > 0 ? "needs" : "agents";
  });
  // A room opened later from outside the list (a link, the palette) shows its tab; a row opened
  // from Needs you keeps the reader on Needs you.
  $effect(() => { if (tab === null && selectedRoom && settled !== "needs") settled = "rooms"; });
  const picked = $derived<AgentTab>(tab ?? settled ?? "agents");
  // Without room access there is no Rooms tab to land on.
  const active = $derived<AgentTab>(picked === "rooms" && !canReadRooms ? "agents" : picked);
  const fleet = useFleetEngines();
  // Phones keep search and filters behind one control; a narrowed list keeps them open.
  let filtersOpen = $state(false);
  const narrowed = $derived(filtered || list === "recent");
  const TABS = $derived<Array<{ value: AgentTab; label: string; count: number | null; attention?: boolean }>>([
    { value: "needs", label: term("section", "needs_you") ?? "Needs you", count: counts.needs, attention: true },
    { value: "agents", label: "Agents", count: counts.agents },
    ...(canReadRooms ? [{ value: "rooms" as const, label: "Rooms", count: counts.rooms }] : []),
  ]);
  const nothingNeedsYou = $derived(fresh && !anyNeeds && !liveRooms.error && failedSends.length === 0 && inbox.needsYou.length === 0 && current > 0);

  let answers = $state<Record<string, Answer>>({});
  async function answer(need: AgentNeed, choice: InlineChoice) {
    const id = need.agent.id;
    const prompt = need.needs.prompt_id;
    // The pressed choice leaves the DOM: focus stays on the row's open button, also after the row moves section.
    const keepFocus = async () => { await tick(); document.getElementById(`client-${id}`)?.focus(); };
    answers = { ...answers, [id]: { prompt, state: "sending" } };
    void keepFocus();
    const ok = await onanswer(need.agent, choice.value);
    const next = { ...answers };
    // No failed send on record means the server answered and did not deliver it.
    if (ok) delete next[id];
    else next[id] = { prompt, state: "failed", message: failedSends.some((send) => send.conversation === id)
      ? "Your answer was not confirmed. Open the conversation to check and retry."
      : "Your answer was not delivered. Open the conversation to retry." };
    answers = next;
    await keepFocus();
  }
  function resetFilters() { search = ""; engine = "all"; }
  /** A Needs-you or not-sent row reads its state word like every other agent row. */
  function agentEntry(key: string, agent: AgentSessionRow, daemon: AgentNeed["daemon"], since: number | null): AgentRow {
    return { type: "agent", key, agent, daemon, state: agentState(agent, daemon, now), unread: unread[agent.id] ?? 0, lastActivity: since, workingSince: workingSince(agent), openQuestion: false };
  }
</script>

<section class="min-h-0 min-w-0 flex-col lg:border-r {agentOpen || selectedRoom ? 'hidden lg:flex' : 'flex'}" aria-label="Conversation list">
  <!-- A focus target for "back to the list"; the tabs name the list visually. -->
  <h2 id="shared-room-heading" tabindex="-1" class="sr-only">Conversations</h2><!-- slop-ok: programmatic focus target (tabindex=-1) -->
  <Tabs.Root value={active} onValueChange={(value) => ontab(value as AgentTab)} class="flex min-h-0 flex-1 flex-col">
    <div class="flex items-center gap-1 border-b px-2 py-0.5">
      <!-- At 320 px the tabs scroll inside this row, never the page. -->
      <div class="-m-1 min-w-0 flex-1 overflow-x-auto p-1">
        <Tabs.List class="w-max gap-1 border-0 bg-transparent p-0" aria-label="Conversations">
          {#each TABS as item (item.value)}
            <!-- Underlined like a tab row, not a pill group: the active tab carries the rule. -->
            <Tabs.Trigger value={item.value} class="min-h-9 shrink-0 gap-1.5 rounded-none border-b-2 border-transparent px-2.5 pointer-coarse:min-h-11 data-[state=active]:border-primary data-[state=active]:bg-transparent" data-tab={item.value}>
              {item.label}
              {#if item.count === null}{#if sessionsUnavailable || (item.value === "rooms" && rooms.error)}<span class="text-muted-foreground" role="img" aria-label="Not available">—</span>{/if}
              {:else}<span class={cn("tabular-nums", item.attention && item.count > 0 ? "font-semibold text-warning-muted-foreground" : "text-muted-foreground")}>{item.count}</span>{/if}
            </Tabs.Trigger>
          {/each}
        </Tabs.List>
      </div>
      <Button variant="outline" size="icon" class="shrink-0 lg:hidden pointer-coarse:size-11" aria-label="Search and filter conversations" aria-expanded={filtersOpen || narrowed} aria-controls="conversation-filters" onclick={() => (filtersOpen = !filtersOpen)}>
        <span class="relative"><SlidersHorizontal class="h-4 w-4" />{#if narrowed}<span class="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-primary" aria-hidden="true"></span>{/if}</span>
      </Button>
    </div>
    <div id="conversation-filters" class={cn("flex flex-wrap items-center gap-2 px-2 pt-2", !(filtersOpen || narrowed) && "max-lg:hidden")}>
      <Input bind:value={search} aria-label="Find a conversation" placeholder="Find a conversation" class="min-w-40 flex-1" />
      {#if $fleet.enabled.length > 1}
        <SimpleSelect aria-label="Engine" id="client-engine" value={engine} onValueChange={(value) => (engine = value as typeof engine)} options={[{ value: "all", label: "All engines" }, ...$fleet.enabled.map((item) => ({ value: item, label: engineLabel(item) }))]} />
      {/if}
      {#if active !== "needs"}
        <!-- A filter on this list (URL `list=recent`), not a second view switch. -->
        <SegmentedControl label="Show conversations" value={list} onChange={onlist} options={[
          { value: "current", label: "Current", hint: "Agents and rooms online now" },
          { value: "recent", label: "Recent", hint: "Offline and ended conversations and closed rooms" },
        ]} />
      {/if}
      <div class="ml-auto flex items-center">
        {#if $authStore.can("agent_messaging.reveal_content")}<Button variant="ghost" size="icon" aria-label="Search messages" title="Search messages" aria-haspopup="dialog" onclick={onsearchmessages}><SearchIcon class="h-4 w-4" /></Button>{/if}
        {#if $authStore.can("agent_messaging.manage")}<Button variant="ghost" size="icon" aria-label="New conversation" title="New conversation: a room or conference" onclick={onnewroom}><PlusIcon class="h-4 w-4" /></Button>{/if}
      </div>
    </div>
    {#if canReadRooms && rooms.error}
      <!-- A fixed hint above the list, never a list row. -->
      <div role="alert" class="mx-2 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-muted px-3 py-2 text-caption">
        <span>Rooms could not be loaded.</span>
        <Button variant="outline" size="sm" onclick={onretryrooms}>Retry rooms</Button>
      </div>
    {/if}
    {#each TABS as item (item.value)}
      <Tabs.Content value={item.value} class="mt-0 min-h-0 flex-1 overflow-y-auto px-2 pb-2 pt-1">
        {#if item.value === active}
          {#if active === "needs"}{@render needsPanel()}{:else if active === "agents"}{@render listPanel("agent")}{:else}{@render listPanel("room")}{/if}
        {/if}
      </Tabs.Content>
    {/each}
  </Tabs.Root>
</section>

{#snippet needsPanel()}
  {#if nothingNeedsYou}<p class="px-3 pb-1 pt-1 text-caption text-muted-foreground">Nothing needs you right now.</p>{/if}
  {#if inbox.needsYou.length}
    <InboxSection id="inbox-needs-you" title={term("section", "needs_you") ?? "Needs you"} count={inbox.needsYou.length} tone="attention" hideTitle>
      {#each inbox.needsYou as item (item.key)}
        {#if item.type === "agent"}
          <InboxRow entry={agentEntry(item.key, item.agent, item.daemon, item.since)} need={item} {now} {reveal} selected={item.agent.id === selectedId}
            canReply={canReply(item.agent)} busy={sending} answer={answers[item.agent.id]?.prompt === item.needs.prompt_id ? answers[item.agent.id] : null}
            controls={agentOpen ? "client-detail" : undefined}
            onopen={() => onselectclient(item.agent.id)} onanswer={(choice) => answer(item, choice)} />
        {:else}
          {@const target = byId.get(item.conversation)}
          {#if target}
            <InboxRow id="send-{item.conversation}" entry={agentEntry(item.key, target, daemonLinks.get(target.id) ?? null, item.since)}
              notSent {now} {reveal} selected={target.id === selectedId} onopen={() => onselectclient(target.id)} />
          {/if}
        {/if}
      {/each}
    </InboxSection>
  {:else if filtered}
    {@render noMatch()}
  {:else if sessionsUnavailable}
    <p class="px-3 py-6 text-center text-caption text-muted-foreground">Agents could not be loaded, so nothing here can say what waits on you.</p>
  {:else if !nothingNeedsYou}
    <!-- Not a calm claim: the list is not a current read over a live link (AGT-2). -->
    <p class="px-3 py-6 text-center text-caption text-muted-foreground">Nothing in the loaded list waits on you.</p>
  {/if}
{/snippet}

{#snippet listPanel(type: "agent" | "room")}
  {@const prefix = type === "agent" ? "inbox" : "inbox-rooms"}
  {#if list === "current"}
    {@const working = ofType(inbox.working, type)}
    {@const ready = ofType(inbox.ready, type)}
    {#if working.length}
      <InboxSection id="{prefix}-working" title={term("section", "working") ?? "Working"} count={working.length}>
        {#each working as entry (entry.key)}{@render row(entry)}{/each}
      </InboxSection>
    {/if}
    {#if ready.length}
      <InboxSection id="{prefix}-ready" title={term("section", "ready") ?? "Ready"} count={ready.length}>
        {#each ready as entry (entry.key)}{@render row(entry)}{/each}
      </InboxSection>
    {/if}
    {#if working.length + ready.length === 0 && !(type === "agent" && sessionsUnavailable)}
      {#if filtered}
        {@render noMatch()}
      {:else if type === "agent"}
        <div class="grid place-items-center px-4 py-10 text-center">
          <BotIcon class="h-8 w-8 text-muted-foreground/60" aria-hidden="true" />
          <h3 class="mt-3 text-body-sm font-semibold">{inbox.needsYou.length ? "No other agent is online" : "No agent is online"}</h3>
          <p class="mx-auto mt-1 max-w-xs text-caption text-muted-foreground">Agents appear here while they are connected{inbox.needsYou.length ? "; the ones waiting on you are under Needs you" : ""}. Offline and ended conversations are under Recent.</p>
          <div class="mt-4 flex flex-wrap justify-center gap-2">
            {#if onstart}<Button size="sm" onclick={onstart}>Start agent</Button>{/if}
            <Button size="sm" variant="outline" onclick={() => onlist("recent")}>Show recent</Button>
          </div>
        </div>
      {:else if !rooms.loading && !rooms.error && rooms.enabled}
        <p class="px-3 py-6 text-center text-caption text-muted-foreground">No room is live. Rooms with an online member appear here; closed rooms are under Recent.</p>
      {/if}
    {/if}
  {:else}
    {@const recent = ofType(inbox.recent, type)}
    {#if recent.length}
      <InboxSection id="{prefix}-recent" title={term("section", "recent") ?? "Recent"} count={recent.length}>
        {#each recent as entry (entry.key)}{@render row(entry)}{/each}
      </InboxSection>
    {:else if filtered}
      {@render noMatch()}
    {:else if !(type === "room" && (historyRooms.loading || rooms.error))}
      <p class="px-3 py-6 text-center text-caption text-muted-foreground">{type === "agent" ? "No recent agents. Offline and ended agents appear here." : "No closed rooms."}</p>
    {/if}
  {/if}
  {#if type === "room"}
    {#if rooms.loading}<div class="px-3 py-2"><StateBlock state="loading" rows={2} message="Loading rooms" /></div>
    {:else if !rooms.enabled && !rooms.error}<p class="px-3 py-2 text-caption text-muted-foreground">Agent messaging is disabled.</p>{/if}
    {#if rooms.hasMore}<Button variant="ghost" size="sm" class="m-2" disabled={rooms.fetchingMore} onclick={onmorerooms}>More rooms</Button>{/if}
  {/if}
{/snippet}

{#snippet row(entry: InboxEntry)}
  {#if entry.type === "agent"}
    <InboxRow {entry} {now} {reveal} selected={entry.agent.id === selectedId} controls={agentOpen ? "client-detail" : undefined} onopen={() => onselectclient(entry.agent.id)} />
  {:else}
    <InboxRow {entry} {now} {reveal} selected={entry.room.id === selectedRoom} onopen={() => onselectroom(entry.room.id)} />
  {/if}
{/snippet}

{#snippet noMatch()}
  <div class="px-3 py-3 text-caption text-muted-foreground"><h3 class="font-medium">No conversations match</h3><button type="button" class="mt-1 min-h-8 text-primary underline pointer-coarse:min-h-11" onclick={resetFilters}>Clear filters</button></div>
{/snippet}
