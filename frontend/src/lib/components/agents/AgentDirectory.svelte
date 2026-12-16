<script lang="ts">
  import type { Engine } from "../../constants/engines";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  /**
   * The Agents list (AGT-1, one list with sections): Current shows Needs you,
   * Working and Ready; Recent shows offline and ended conversations and inactive
   * rooms. Sleeping conversations stay in Current (Ready): a message wakes them.
   * Sections, order and the listing rule come from the inbox model; this
   * component lays them out and handles inline answers. One header row holds the
   * Current/Recent filter and the list's actions; search and the engine filter
   * sit under it from lg and behind one "Search and filter" control below lg, so
   * the first row starts near the top on a phone. On a phone the row keeps one search entry point
   * (the find control; "Search messages" moves into its panel) and one "+" (a menu with Start agent
   * and New conversation, while the page's own Start agent button steps aside), review 2 P2-16.
   * One kind filter above the sections (All · Agents · Groups · Projects · Server, URL `kind=`) narrows
   * the same list; Needs you never goes away behind it (AGT-1, operator decision 2026-12-15).
   */
  import { tick } from "svelte";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SearchIcon from "@lucide/svelte/icons/search";
  import BotIcon from "@lucide/svelte/icons/bot";
  import SlidersHorizontal from "@lucide/svelte/icons/sliders-horizontal";
  import PanelLeftCloseIcon from "@lucide/svelte/icons/panel-left-close";
  import PanelLeftOpenIcon from "@lucide/svelte/icons/panel-left-open";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import ServerIcon from "@lucide/svelte/icons/server";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { matchingRooms, type ChatRoom } from "#lib/api/roomChats.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import SegmentedControl from "#lib/components/page/SegmentedControl.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { matchingAgents } from "#lib/agents/directory.ts";
  import InboxRow from "./InboxRow.svelte";
  import InboxSection from "./InboxSection.svelte";
  import type { ListFilter } from "./inbox-text";
  import { buildInbox, type AgentNeed, type AgentRow, type InboxEntry, type InlineChoice, type SendIssue } from "#lib/agents/inbox.ts";
  import { agentState, workingSince } from "#lib/agents/liveness.ts";
  import type { DaemonLink } from "#lib/agents/daemon.ts";
  import { roomWorkingMembers } from "#lib/agents/room-delivery.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { KIND_OPTIONS, showsAgents, showsRooms, type KindFilter } from "#lib/agents/kind-filter.ts";

  /** An inline answer in flight or refused, for one prompt: a newer question never shows an older failure. */
  type Answer = { prompt: string | undefined; state: "sending" } | { prompt: string | undefined; state: "failed"; message: string };
  type RoomList = { rooms: ChatRoom[]; enabled: boolean; hasMore: boolean; loading: boolean; error: boolean; fetchingMore: boolean };

  type Props = {
    /** Folded to an icon rail (from lg). */
    rail?: boolean;
    ontoggle: () => void;
    /** The rows to list: direct sessions and daemon conversations (`joinDaemon`). */
    sessions: AgentSessionRow[];
    /** Daemon link per row id, from the same join the conversation uses. */
    daemonLinks: ReadonlyMap<string, DaemonLink>;
    /** Local unread replies per session id (PLAN §6 decision 6). */
    unread: Readonly<Record<string, number>>;
    /** Rooms from `view=live` (Current) and `view=history` (Recent). */
    liveRooms: RoomList;
    historyRooms: RoomList;
    /** This browser's sends that did not go through, per session id (a line on the agent's row). */
    sendIssues: Readonly<Record<string, SendIssue>>;
    /** The agent list is a current read over an open live link ("Nothing needs you" may show). */
    fresh: boolean;
    /** Agent sessions are on; off, nothing is in Needs you (as the rail badge). */
    sessionsEnabled: boolean;
    /** Listed agents that need the operator, filtered out or not (the workspace counts all rows by the badge's rule). */
    needsTotal: number;
    /** A direct send or answer is in flight; inline answers wait for it. */
    sending: boolean;
    /** The agent list failed to load and nothing is known. */
    sessionsUnavailable: boolean;
    list: ListFilter;
    onlist: (value: ListFilter) => void;
    /** The kind filter (URL `kind=`); the rooms passed are already the ones of this kind. */
    kind: KindFilter;
    onkind: (value: KindFilter) => void;
    /** The Server stream is open in the pane. */
    streamOpen: boolean;
    onselectstream: () => void;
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
    /** The first Needs-you agent of the unfiltered Current list; the workspace decides whether to open it. */
    onautoopen?: (id: string) => void;
  };
  let {
    rail = false, ontoggle, sessions, daemonLinks, unread, liveRooms, historyRooms, sendIssues, fresh, sessionsUnavailable,
    sessionsEnabled, needsTotal, sending, list, onlist, kind, onkind, streamOpen, onselectstream, search = $bindable(""), engine = $bindable("all"),
    now, selectedId, selectedRoom, agentOpen, canReply, onanswer,
    onselectclient, onselectroom, onretryrooms, onmorerooms, onsearchmessages, onnewroom, onstart, onautoopen,
  }: Props = $props();

  const canReadRooms = $derived($authStore.can("agent_messaging.read"));
  const reveal = $derived($authStore.can("agent_portal.reveal_transcript"));
  const filtered = $derived(Boolean(search.trim()) || engine !== "all");
  const agents = $derived(showsAgents(kind) ? matchingAgents(sessions, search, engine) : []);
  // Working members from the agent snapshot win over the server's working_count (room-delivery rules).
  const roomActivity = $derived(Object.fromEntries([...liveRooms.rooms, ...historyRooms.rooms].flatMap((room) => {
    const working = roomWorkingMembers(room.members, sessionsUnavailable ? null : sessions);
    return working ? [[room.id, working.size]] : [];
  })));
  const inbox = $derived(buildInbox({
    agents,
    rooms: showsRooms(kind) ? matchingRooms(liveRooms.rooms, search, engine) : [],
    historyRooms: showsRooms(kind) && list === "recent" ? matchingRooms(historyRooms.rooms, search, engine) : [],
    sendIssues,
    sessionsEnabled,
    roomActivity,
    daemonLinks,
    unreadAgents: unread,
    now,
  }));
  const current = $derived(inbox.needsYou.length + inbox.working.length + inbox.ready.length);
  const rooms = $derived(list === "recent" ? historyRooms : liveRooms);
  const fleet = useFleetEngines();
  // Below lg search and the engine filter sit behind one control (below 640 px the kind filter too); a narrowed list keeps them open.
  let filtersOpen = $state(false);
  const narrowed = $derived(filtered || list === "recent" || kind !== "all");
  const issues = $derived(Object.keys(sendIssues).length);
  const nothingNeedsYou = $derived(fresh && needsTotal === 0 && !liveRooms.error && issues === 0 && inbox.needsYou.length === 0 && (current > 0 || kind === "server"));
  /** Needs-you rows a search or engine filter hides (AGENTS-05c): said at the top, with Clear filters. */
  const hiddenNeeds = $derived(filtered && showsAgents(kind) ? Math.max(0, needsTotal - inbox.needsYou.length) : 0);
  /** Only agents ever need the operator: under Groups, Projects and Server the section's place says where they are. */
  const otherNeeds = $derived(!showsAgents(kind) ? needsTotal : 0);
  // The Agents segment carries the one number the operator must act on (C1); a role that may not answer sees none.
  const canAnswer = $derived($authStore.can("agent_portal.manage"));
  const kindOptions = $derived(KIND_OPTIONS.map((option) => option.value === "agents" && canAnswer && needsTotal > 0 ? { ...option, count: needsTotal } : option));

  /** Something the folded list cannot say: a narrowed list, waiting agents elsewhere, or rooms that failed. */
  const railNotice = $derived(!rail ? "" : hiddenNeeds > 0 || otherNeeds > 0 ? "Some agents that need you are not listed" : canReadRooms && rooms.error ? "Rooms could not be loaded" : narrowed ? "The list is filtered" : "");

  // Direction A: the list leads with Needs you; from lg its first agent may open beside it (the workspace's rule).
  $effect(() => {
    const first = inbox.needsYou[0];
    if (first && list === "current" && !filtered && kind === "all") onautoopen?.(first.agent.id);
  });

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
    else next[id] = { prompt, state: "failed", message: sendIssues[id] === "not_confirmed"
      ? "Your answer was not confirmed. Open the conversation to check and retry."
      : "Your answer was not delivered. Open the conversation to retry." };
    answers = next;
    await keepFocus();
  }
  function resetFilters() { search = ""; engine = "all"; }
  /** A Needs-you row reads its state word, and any send that did not go through, like every other agent row. */
  function agentEntry(key: string, agent: AgentSessionRow, daemon: AgentNeed["daemon"], since: number | null): AgentRow {
    return { type: "agent", key, agent, daemon, state: agentState(agent, daemon, now), unread: unread[agent.id] ?? 0, lastActivity: since, workingSince: workingSince(agent), openQuestion: false, sendIssue: sendIssues[agent.id] ?? null };
  }
</script>

<section class="min-h-0 min-w-0 flex-col lg:border-r {agentOpen || selectedRoom || streamOpen ? 'hidden lg:flex' : 'flex'}" aria-label="Conversation list">
  <!-- One header row: the heading (read, not shown below 640 px), the Current/Recent filter and the list's actions. -->
  <div class={cn("flex flex-wrap items-center gap-2 max-sm:px-2 max-sm:py-0", rail ? "justify-center px-1 py-2" : "px-3 py-2")}>
    <h2 id="shared-room-heading" tabindex="-1" class={cn("mr-auto text-body-sm font-semibold max-sm:sr-only lg:sr-only", rail && "sr-only")}>Conversations</h2><!-- slop-ok: programmatic focus target (tabindex=-1) -->
    <!-- A filter on this list (URL `list=recent`), not a second view switch. -->
    {#if kind !== "server" && !rail}
      <SegmentedControl label="Show conversations" value={list} onChange={onlist} options={[
        { value: "current", label: "Current", hint: "Agents and rooms online now" },
        { value: "recent", label: "Recent", hint: "Offline and ended conversations and closed rooms" },
      ]} />
    {/if}
    <!-- Search, New and the filter control stay together at the row's end when a narrow directory wraps the header. -->
    <div class={cn("flex items-center", rail ? "flex-col" : "ml-auto")}>
      {#if !rail && $authStore.can("agent_messaging.reveal_content")}<Button variant="ghost" size="icon" class="max-sm:hidden pointer-coarse:size-11" aria-label="Search messages" title="Search messages" aria-haspopup="dialog" onclick={onsearchmessages}><SearchIcon class="h-4 w-4" /></Button>{/if}
      {#if !rail && $authStore.can("agent_messaging.manage")}<Button variant="ghost" size="icon" class={cn("pointer-coarse:size-11", onstart && "max-sm:hidden")} aria-label="New conversation" title="New conversation: a room or conference" onclick={onnewroom}><PlusIcon class="h-4 w-4" /></Button>{/if}
      {#if onstart}
        <!-- On a phone the page's Start agent steps aside: one "+" for both ways to start (P2-16). -->
        <div class="sm:hidden">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              {#snippet child({ props })}
                <Button {...props} variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label="Start an agent or a conversation"><PlusIcon class="h-4 w-4" /></Button>
              {/snippet}
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item onSelect={onstart}>Start agent</DropdownMenu.Item>
              {#if $authStore.can("agent_messaging.manage")}<DropdownMenu.Item onSelect={onnewroom}>New conversation</DropdownMenu.Item>{/if}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
        </div>
      {/if}
      <Button variant="ghost" size="icon" class="lg:hidden pointer-coarse:size-11" aria-label="Find and filter conversations" aria-expanded={filtersOpen || narrowed} aria-controls="conversation-filters" onclick={() => (filtersOpen = !filtersOpen)}>
        <span class="relative"><SlidersHorizontal class="h-4 w-4" />{#if narrowed}<span class="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-primary" aria-hidden="true"></span>{/if}</span>
      </Button>
      <Button variant="ghost" size="icon" class="max-lg:hidden pointer-coarse:size-11" aria-label={rail ? "Expand conversation list" : "Collapse conversation list"} title={rail ? (railNotice ? `Expand conversation list · ${railNotice}` : "Expand conversation list") : "Collapse conversation list"} aria-expanded={!rail} aria-controls="conversation-list-items" onclick={ontoggle}>
        <span class="relative">{#if rail}<PanelLeftOpenIcon class="h-4 w-4" />{:else}<PanelLeftCloseIcon class="h-4 w-4" />{/if}{#if railNotice}<span class="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-warning" aria-hidden="true"></span><span class="sr-only">{railNotice}</span>{/if}</span>
      </Button>
    </div>
  </div>
  <!-- The kind filter: a filter on this one list (URL `kind=`), not tabs; Needs you stays under every kind.
       Below 640 px it waits behind "Find and filter conversations" with search, so the first row stays within 200 px. -->
  {#if !rail}
  <div class="px-2 max-sm:hidden">
    <SegmentedControl compact label="Show kind" value={kind} onChange={onkind} options={kindOptions} class="w-full [&>button]:grow [&>button]:px-1.5" />
  </div>
  <div id="conversation-filters" class={cn("flex flex-wrap items-center gap-2 px-2 pt-2", !(filtersOpen || narrowed) && "max-lg:hidden")}>
    <div class="w-full sm:hidden">
      <SegmentedControl compact label="Show kind" value={kind} onChange={onkind} options={kindOptions} class="w-full" />
    </div>
    <Input bind:value={search} aria-label="Find a conversation" placeholder="Find a conversation" class="min-w-40 flex-1" />
    {#if $authStore.can("agent_messaging.reveal_content")}<Button variant="outline" size="sm" class="sm:hidden pointer-coarse:min-h-11" aria-haspopup="dialog" onclick={onsearchmessages}><SearchIcon class="h-4 w-4" /> Search messages</Button>{/if}
    {#if $fleet.enabled.length > 1}
      <SimpleSelect aria-label="Engine" id="client-engine" value={engine} onValueChange={(value) => (engine = value as typeof engine)} options={[{ value: "all", label: "All engines" }, ...$fleet.enabled.map((item) => ({ value: item, label: engineLabel(item) }))]} />
    {/if}
  </div>
  {/if}
  {#if !rail && canReadRooms && rooms.error && showsRooms(kind)}
    <!-- A fixed hint above the list, never a list row. -->
    <div role="alert" class="mx-2 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/30 bg-warning-muted px-3 py-2 text-caption">
      <span>Rooms could not be loaded.</span>
      <Button variant="outline" size="sm" onclick={onretryrooms}>Retry rooms</Button>
    </div>
  {/if}
  <div id="conversation-list-items" class={cn("relative min-h-0 flex-1 overflow-y-auto max-sm:pt-0.5", rail ? "p-1" : "p-2")}>
    {#if kind === "server"}
      {#if !rail && nothingNeedsYou}<p class="px-3 pb-1 pt-1 text-caption text-muted-foreground">Nothing needs you right now.</p>{/if}
      {@render needsElsewhere()}
      <InboxSection {rail} id="inbox-server" title="Server" count={1}>
        <li class="list-none">
          <div class="rounded-md transition-colors {streamOpen ? 'bg-primary/15' : 'hover:bg-muted/70'}">
            <button type="button" id="server-stream-row" class="flex min-h-12 w-full items-start gap-3 rounded-md py-2 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {rail ? 'justify-center px-0' : 'px-3'}" title={rail ? "Server messages" : undefined} aria-current={streamOpen ? "true" : undefined} aria-controls={streamOpen ? "server-stream" : undefined} onclick={onselectstream}>
              <span class="mt-0.5 grid h-9 w-9 shrink-0 place-content-center rounded-md border bg-background" aria-hidden="true"><ServerIcon class="h-4 w-4" /></span>
              <span class={rail ? "sr-only" : "min-w-0 flex-1"}>
                <span class="block truncate text-body-sm font-semibold">Server messages</span>
                <span class="mt-0.5 block text-caption text-muted-foreground">Account, plan, quota and presence notices the server sent to agents · read only</span>
              </span>
            </button>
          </div>
        </li>
      </InboxSection>
    {:else if list === "current"}
      {#if !rail && nothingNeedsYou}<p class="px-3 pb-1 pt-1 text-caption text-muted-foreground">Nothing needs you right now.</p>{/if}
      {@render needsElsewhere()}
      {#if !rail && hiddenNeeds > 0}
        <p class="flex flex-wrap items-center gap-x-2 px-3 pb-1 pt-1 text-caption text-warning-muted-foreground" data-hidden-needs>
          <span class="font-medium">{hiddenNeeds} more {hiddenNeeds === 1 ? "needs" : "need"} you</span><span aria-hidden="true">·</span><button type="button" class="min-h-8 text-primary underline pointer-coarse:min-h-11" onclick={resetFilters}>Clear filters</button>
        </p>
      {/if}
      {#if inbox.needsYou.length}
        <InboxSection {rail} id="inbox-needs-you" title={term("section", "needs_you") ?? "Needs you"} count={inbox.needsYou.length} tone="attention">
          {#each inbox.needsYou as item (item.key)}
            <InboxRow {rail} entry={agentEntry(item.key, item.agent, item.daemon, item.since)} need={item} {now} {reveal} selected={item.agent.id === selectedId}
              canReply={canReply(item.agent)} busy={sending} answer={answers[item.agent.id]?.prompt === item.needs.prompt_id ? answers[item.agent.id] : null}
              controls={agentOpen ? "client-detail" : undefined}
              onopen={() => onselectclient(item.agent.id)} onanswer={(choice) => answer(item, choice)} />
          {/each}
        </InboxSection>
      {/if}
      {#if inbox.working.length}
        <InboxSection {rail} id="inbox-working" title={term("section", "working") ?? "Working"} count={inbox.working.length}>
          {#each inbox.working as entry (entry.key)}{@render row(entry)}{/each}
        </InboxSection>
      {/if}
      {#if inbox.ready.length}
        <InboxSection {rail} id="inbox-ready" title={term("section", "ready") ?? "Ready"} count={inbox.ready.length}>
          {#each inbox.ready as entry (entry.key)}{@render row(entry)}{/each}
        </InboxSection>
      {/if}
      {#if current === 0 && !sessionsUnavailable}
        {#if rail}
          <!-- The expand control says why nothing shows. -->
        {:else if filtered}
          {@render noMatch()}
        {:else if !(canReadRooms && liveRooms.loading)}
          <div class="grid place-items-center px-4 py-10 text-center">
            <BotIcon class="h-8 w-8 text-muted-foreground/60" aria-hidden="true" />
            <h3 class="mt-3 text-body-sm font-semibold">{kind === "groups" ? "No group is online" : kind === "projects" ? "No project room is open" : "No agent is online"}</h3>
            <p class="mx-auto mt-1 max-w-xs text-caption text-muted-foreground">{kind === "groups" ? "Groups with an agent online appear here. All the other groups are under Recent." : kind === "projects" ? "Project and host rooms, conferences and shared rooms appear here while an agent is connected. Closed ones are under Recent." : "Agents and rooms appear here while they are connected. Offline and ended conversations are under Recent."}</p>
            <div class="mt-4 flex flex-wrap justify-center gap-2">
              {#if onstart && showsAgents(kind)}<Button size="sm" onclick={onstart}>Start agent</Button>{/if}
              <Button size="sm" variant="outline" onclick={() => onlist("recent")}>Show recent</Button>
            </div>
          </div>
        {/if}
      {/if}
    {:else}
      {@render needsElsewhere()}
      {#if inbox.recent.length}
        <InboxSection {rail} id="inbox-recent" title={term("section", "recent") ?? "Recent"} count={inbox.recent.length}>
          {#each inbox.recent as entry (entry.key)}{@render row(entry)}{/each}
        </InboxSection>
      {:else if filtered}
        {#if !rail}{@render noMatch()}{/if}
      {:else if !rail && !(canReadRooms && historyRooms.loading)}
        <p class="px-3 py-6 text-center text-caption text-muted-foreground">{kind === "groups" ? "No other groups." : kind === "projects" ? "No closed project or host rooms." : "No recent conversations. Offline and ended agents and closed rooms appear here."}</p>
      {/if}
    {/if}
    {#if canReadRooms && kind !== "server" && showsRooms(kind)}
      {#if rooms.loading}<div class={rail ? "sr-only" : "px-3 py-2"}><StateBlock state="loading" rows={2} message="Loading rooms" /></div>
      {:else if !rail && !rooms.enabled && !rooms.error}<p class="px-3 py-2 text-caption text-muted-foreground">Agent messaging is disabled.</p>{/if}
      {#if rooms.hasMore}<Button variant="ghost" size={rail ? "icon" : "sm"} class={rail ? "mx-auto flex" : "m-2"} aria-label={rail ? "More rooms" : undefined} disabled={rooms.fetchingMore} onclick={onmorerooms}>{#if rail}<EllipsisIcon class="h-4 w-4" />{:else}More rooms{/if}</Button>{/if}
    {/if}
  </div>
</section>

{#snippet row(entry: InboxEntry)}
  {#if entry.type === "agent"}
    <InboxRow {rail} {entry} {now} {reveal} selected={entry.agent.id === selectedId} controls={agentOpen ? "client-detail" : undefined} onopen={() => onselectclient(entry.agent.id)} />
  {:else}
    <InboxRow {rail} {entry} {now} {reveal} selected={entry.room.id === selectedRoom} onopen={() => onselectroom(entry.room.id)} />
  {/if}
{/snippet}

{#snippet needsElsewhere()}
  {#if !rail && otherNeeds > 0}
    <!-- Needs you never disappears behind a kind: where the waiting agents are, with one step to them. -->
    <p class="flex flex-wrap items-center gap-x-2 px-3 pb-1 pt-1 text-caption text-warning-muted-foreground" data-other-needs>
      <span class="font-medium">{otherNeeds} {otherNeeds === 1 ? "agent needs" : "agents need"} you</span><span aria-hidden="true">·</span><button type="button" class="min-h-8 text-primary underline pointer-coarse:min-h-11" onclick={() => onkind("agents")}>Show agents</button>
    </p>
  {/if}
{/snippet}

{#snippet noMatch()}
  <div class="px-3 py-3 text-caption text-muted-foreground"><h3 class="font-medium">No conversations match</h3><button type="button" class="mt-1 min-h-8 text-primary underline pointer-coarse:min-h-11" onclick={resetFilters}>Clear filters</button></div>
{/snippet}
