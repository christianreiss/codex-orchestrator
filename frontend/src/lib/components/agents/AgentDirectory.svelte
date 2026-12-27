<script lang="ts">
  /**
   * The Agents list (AGT-1): one row of controls, then Needs you, Working and Ready, and at the end Recent,
   * which opens in place (URL `list=recent`). The kind (URL `kind=`) and the engine narrow the same list; who
   * needs the operator never disappears behind them. Sections, order and the listing rule come from the inbox
   * model; this component lays them out and answers questions in the row.
   */
  import { tick, untrack } from "svelte";
  import { flip } from "svelte/animate";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import MessageSquarePlusIcon from "@lucide/svelte/icons/message-square-plus";
  import PanelLeftCloseIcon from "@lucide/svelte/icons/panel-left-close";
  import PanelLeftOpenIcon from "@lucide/svelte/icons/panel-left-open";
  import SearchIcon from "@lucide/svelte/icons/search";
  import ServerIcon from "@lucide/svelte/icons/server";
  import XIcon from "@lucide/svelte/icons/x";
  import { FilterMenu, FilterOptions, IconAction, StateBlock } from "#lib/components/page/index.ts";
  import { showSearch } from "#lib/components/page/list-search.svelte.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { matchingRooms, type ChatRoom } from "#lib/api/roomChats.ts";
  import type { DaemonLink } from "#lib/agents/daemon.ts";
  import { matchingAgents } from "#lib/agents/directory.ts";
  import { buildInbox, type AgentNeed, type AgentRow, type InboxEntry, type InlineChoice, type SendIssue } from "#lib/agents/inbox.ts";
  import { KIND_OPTIONS, showsAgents, showsRooms, type KindFilter } from "#lib/agents/kind-filter.ts";
  import { agentState, workingSince } from "#lib/agents/liveness.ts";
  import { roomWorkingMembers } from "#lib/agents/room-delivery.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import InboxRow from "./InboxRow.svelte";
  import InboxSection from "./InboxSection.svelte";
  import type { ListFilter } from "./inbox-text";
  import { ROW_MS, rowMotion } from "./row-motion";

  /** An inline answer in flight or refused, for one prompt: a newer question never shows an older failure. */
  type Answer = { prompt: string | undefined; state: "sending" } | { prompt: string | undefined; state: "failed"; message: string };
  type RoomList = { rooms: ChatRoom[]; enabled: boolean; hasMore: boolean; loading: boolean; error: boolean; fetchingMore: boolean };

  type Props = {
    /** Folded to avatars (from lg). */
    rail?: boolean;
    ontoggle: () => void;
    /** The rows to list: direct sessions and daemon conversations (`joinDaemon`). */
    sessions: AgentSessionRow[];
    /** Daemon link per row id, from the same join the conversation uses. */
    daemonLinks: ReadonlyMap<string, DaemonLink>;
    /** Local unread replies per session id. */
    unread: Readonly<Record<string, number>>;
    /** Rooms with somebody online (`view=live`), and the others for Recent (`view=history`). */
    liveRooms: RoomList;
    historyRooms: RoomList;
    /** This browser's sends that did not go through, per session id (a line on the agent's row). */
    sendIssues: Readonly<Record<string, SendIssue>>;
    /** The agent list is a current read over an open live link ("Nothing needs you" may show). */
    fresh: boolean;
    /** Agent sessions are on; off, nothing is in Needs you (as the navigation badge). */
    sessionsEnabled: boolean;
    /** Agents that need the operator, filtered out or not. */
    needsTotal: number;
    /** A direct send or answer is in flight; inline answers wait for it. */
    sending: boolean;
    /** The agent list failed to load and nothing is known. */
    sessionsUnavailable: boolean;
    /** Recent is open. */
    list: ListFilter;
    onlist: (value: ListFilter) => void;
    /** The kind filter; the rooms passed are already the ones of this kind. */
    kind: KindFilter;
    onkind: (value: KindFilter) => void;
    streamOpen: boolean;
    onselectstream: () => void;
    search: string;
    engine: "all" | Engine;
    now: number;
    selectedId: string | null;
    selectedRoom: string | null;
    /** A direct conversation is open (its pane carries `id="client-detail"`). */
    agentOpen: boolean;
    canReply: (row: AgentSessionRow) => boolean;
    onanswer: (row: AgentSessionRow, value: string) => Promise<boolean>;
    onselectclient: (id: string) => void;
    onselectroom: (id: string) => void;
    onretryrooms: () => void;
    onmorerooms: (from: "live" | "recent") => void;
    /** Look for this text in the messages themselves. */
    onsearchmessages: (text: string) => void;
    onnewroom: () => void;
    /** Open the Start agent sheet; absent when the operator may not start agents. */
    onstart?: () => void;
    /** The first Needs-you agent of the whole list; the workspace decides whether to open it. */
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
  const canAnswer = $derived($authStore.can("agent_portal.manage"));
  const recentOpen = $derived(list === "recent");
  const words = $derived(search.trim());
  $effect(() => { if (words) return untrack(() => showSearch(words)); });
  const filtered = $derived(Boolean(words) || engine !== "all");
  const agents = $derived(showsAgents(kind) ? matchingAgents(sessions, search, engine) : []);
  // Working members from the agent snapshot win over the server's working_count (room-delivery rules).
  const roomActivity = $derived(Object.fromEntries([...liveRooms.rooms, ...historyRooms.rooms].flatMap((room) => {
    const working = roomWorkingMembers(room.members, sessionsUnavailable ? null : sessions);
    return working ? [[room.id, working.size]] : [];
  })));
  const inbox = $derived(buildInbox({
    agents,
    rooms: showsRooms(kind) ? matchingRooms(liveRooms.rooms, search, engine) : [],
    historyRooms: showsRooms(kind) && recentOpen ? matchingRooms(historyRooms.rooms, search, engine) : [],
    sendIssues,
    sessionsEnabled,
    roomActivity,
    daemonLinks,
    unreadAgents: unread,
    now,
  }));
  const current = $derived(inbox.needsYou.length + inbox.working.length + inbox.ready.length);
  // A sleeping agent stands in Ready, a room can be in both reads: nobody is listed twice.
  const recent = $derived.by(() => {
    const above = new Set([...inbox.needsYou, ...inbox.working, ...inbox.ready].map((entry) => entry.key));
    return inbox.recent.filter((entry) => !above.has(entry.key));
  });
  const fleet = useFleetEngines();
  const nothingNeedsYou = $derived(fresh && sessionsEnabled && needsTotal === 0 && !liveRooms.error && Object.keys(sendIssues).length === 0 && inbox.needsYou.length === 0 && (current > 0 || kind === "server"));
  /** Needs-you rows a search or the engine hides (AGENTS-05c). */
  const hiddenNeeds = $derived(filtered && showsAgents(kind) ? Math.max(0, needsTotal - inbox.needsYou.length) : 0);
  /** Only agents ever need the operator: under Groups, Projects and Server a line says where they are. */
  const otherNeeds = $derived(showsAgents(kind) ? 0 : needsTotal);
  const roomsFailed = $derived(canReadRooms && showsRooms(kind) && (liveRooms.error || (recentOpen && historyRooms.error)));

  const kindOptions = $derived(KIND_OPTIONS.map(({ value, label, hint }) => ({ value, label, hint: value === "agents" && canAnswer && needsTotal > 0 ? `${needsTotal} need${needsTotal === 1 ? "s" : ""} you` : hint })));
  const engineOptions = $derived([{ value: "all" as "all" | Engine, label: "All engines" }, ...$fleet.enabled.map((item) => ({ value: item as "all" | Engine, label: engineLabel(item) }))]);
  /** What the filter menu narrows, each with its own way back. */
  const narrowedBy = $derived([
    ...(kind === "all" ? [] : [{ key: "kind", label: KIND_OPTIONS.find((option) => option.value === kind)!.label, clear: () => onkind("all") }]),
    ...(engine === "all" ? [] : [{ key: "engine", label: engineLabel(engine), clear: () => { engine = "all"; } }]),
  ]);
  /** Something the folded list cannot say. */
  const railNotice = $derived(!rail ? "" : hiddenNeeds > 0 || otherNeeds > 0 ? "Some agents that need you are not listed" : roomsFailed ? "Could not load the rooms" : narrowedBy.length || words ? "The list is filtered" : "");

  // From lg the first agent that needs the operator may open beside the list (the workspace's rule).
  $effect(() => {
    const first = inbox.needsYou[0];
    if (first && !recentOpen && !filtered && kind === "all") onautoopen?.(first.agent.id);
  });

  // Rows glide when they change their place. Only a changed order is measured, not every tick of the clock.
  const motion = rowMotion();
  let rows = $state<HTMLElement | null>(null);
  const order = $derived([inbox.needsYou, inbox.working, inbox.ready, recentOpen ? recent : []].map((section) => section.map((entry) => entry.key).join(" ")).join("|"));
  $effect.pre(() => { void order; motion.remember(rows); });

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
  let field = $state<HTMLInputElement | null>(null);
  function resetFilters() { search = ""; engine = "all"; }
  function clearMenu() { engine = "all"; if (kind !== "all") onkind("all"); }
  /** A Needs-you row reads its state word, and any send that did not go through, like every other agent row. */
  function agentEntry(key: string, agent: AgentSessionRow, daemon: AgentNeed["daemon"], since: number | null): AgentRow {
    return { type: "agent", key, agent, daemon, state: agentState(agent, daemon, now), unread: unread[agent.id] ?? 0, lastActivity: since, workingSince: workingSince(agent), openQuestion: false, sendIssue: sendIssues[agent.id] ?? null };
  }
</script>

<section class="min-h-0 min-w-0 flex-col lg:border-r {agentOpen || selectedRoom || streamOpen ? 'hidden lg:flex' : 'flex'}" aria-label="Conversation list">
  <h2 id="shared-room-heading" tabindex="-1" class="sr-only">Conversations</h2>
  <div class={cn("flex shrink-0 items-center gap-1", rail ? "flex-col py-2" : "flex-wrap px-[min(1rem,5vw)] pb-1 pt-3 md:px-6 lg:pl-8 lg:pr-3")}>
    {#if !rail}
      <div class="group/search relative min-w-[min(8rem,100%)] flex-1">
        <SearchIcon class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground transition-colors group-focus-within/search:text-foreground" aria-hidden="true" />
        <Input bind:ref={field} bind:value={search} aria-label="Find a conversation" placeholder="Search" class={cn("pl-9", search && "pr-9")} />
        {#if search}<button type="button" class="absolute right-1 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="Clear search" onclick={() => { search = ""; field?.focus(); }}><XIcon class="h-4 w-4" aria-hidden="true" /></button>{/if}
      </div>
      <FilterMenu compact label="Filter conversations" active={narrowedBy.length} onClear={clearMenu}>
        <FilterOptions label="Show" options={kindOptions} value={kind} onChange={onkind} />
        {#if $fleet.enabled.length > 1}<FilterOptions label="Engine" options={engineOptions} value={engine} onChange={(value) => (engine = value)} />{/if}
      </FilterMenu>
      {#if $authStore.can("agent_messaging.manage")}<IconAction label="New group chat" onclick={onnewroom}><MessageSquarePlusIcon /></IconAction>{/if}
    {/if}
    <Button variant="ghost" size="icon" class="max-lg:hidden pointer-coarse:size-11" aria-label={rail ? "Expand conversation list" : "Collapse conversation list"} title={rail && railNotice ? `Expand conversation list · ${railNotice}` : rail ? "Expand conversation list" : "Collapse conversation list"} aria-expanded={!rail} aria-controls="conversation-list-items" onclick={ontoggle}>
      <span class="relative">{#if rail}<PanelLeftOpenIcon class="h-4 w-4" />{:else}<PanelLeftCloseIcon class="h-4 w-4" />{/if}{#if railNotice}<span class="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-attention-mark" aria-hidden="true"></span><span class="sr-only">{railNotice}</span>{/if}</span>
    </Button>
  </div>

  {#if !rail}
    <div class="shrink-0 px-[min(1rem,5vw)] text-body-sm empty:hidden md:px-6 lg:pl-8 lg:pr-5">
      {#if narrowedBy.length}
        <div class="flex flex-wrap gap-1.5 py-1">
          {#each narrowedBy as item (item.key)}
            <button type="button" class="inline-flex min-h-7 items-center gap-1 rounded-full bg-accent pl-2.5 pr-2 text-body-sm font-medium text-accent-foreground outline-hidden transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring" aria-label="{item.label}, remove filter" onclick={item.clear}>{item.label}<XIcon class="h-3.5 w-3.5" aria-hidden="true" /></button>
          {/each}
        </div>
      {/if}
      {#if otherNeeds > 0}
        <p class="flex flex-wrap items-center gap-x-1.5 py-1" data-other-needs><span class="font-medium text-warning">{otherNeeds} {otherNeeds === 1 ? "agent needs" : "agents need"} you</span><span aria-hidden="true">·</span><button type="button" class="link min-h-6" onclick={() => onkind("agents")}>Show agents</button></p>
      {:else if hiddenNeeds > 0}
        <p class="flex flex-wrap items-center gap-x-1.5 py-1" data-hidden-needs><span class="font-medium text-warning">{hiddenNeeds} {inbox.needsYou.length ? "more" : hiddenNeeds === 1 ? "agent" : "agents"} {hiddenNeeds === 1 ? "needs" : "need"} you</span><span aria-hidden="true">·</span><button type="button" class="link min-h-6" onclick={resetFilters}>Clear filters</button></p>
      {/if}
      {#if roomsFailed}
        <div role="alert" class="my-1 flex flex-wrap items-center gap-x-2 rounded-md bg-destructive-muted py-1 pl-3 pr-1 text-destructive-muted-foreground">
          <span class="min-w-0 flex-1">Could not load the rooms.</span>
          <Button variant="ghost" size="sm" class="text-destructive-muted-foreground" onclick={onretryrooms}>Retry rooms</Button>
        </div>
      {/if}
      {#if nothingNeedsYou}<p class="py-1 text-muted-foreground">Nothing needs you right now.</p>{/if}
    </div>
  {/if}

  <div id="conversation-list-items" bind:this={rows} class={cn("relative min-h-0 flex-1 overflow-y-auto pb-4", rail ? "px-1" : "scroll-pt-9 px-1 md:px-3 lg:pl-5")}>
    {#if !rail && words.length > 1 && $authStore.can("agent_messaging.reveal_content")}
      <button type="button" class="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-body text-muted-foreground outline-hidden transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" aria-haspopup="dialog" onclick={() => onsearchmessages(words)}>
        <span class="grid h-9 w-9 shrink-0 place-items-center" aria-hidden="true"><SearchIcon class="h-4 w-4" /></span><span class="min-w-0 truncate">Search messages for “{words}”</span>
      </button>
    {/if}
    {#if kind === "server"}
      <ul aria-label="Server">
        <li class="list-none">
          <button type="button" id="server-stream-row" class={cn("flex w-full items-center gap-3 rounded-lg py-2 text-left outline-hidden transition-colors duration-operator focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", rail ? "justify-center px-0" : "min-h-14 px-3", streamOpen ? "bg-accent" : "hover:bg-muted")} title={rail ? "Server messages" : undefined} aria-current={streamOpen ? "true" : undefined} aria-controls={streamOpen ? "server-stream" : undefined} onclick={onselectstream}>
            <span class="grid h-9 w-9 shrink-0 place-content-center rounded-md bg-secondary text-muted-foreground" aria-hidden="true"><ServerIcon class="h-4 w-4" /></span>
            <span class={rail ? "sr-only" : "min-w-0 flex-1"}><span class="block truncate text-body font-medium">Server messages</span><span class="block truncate text-body-sm text-muted-foreground">What the server told agents · read only</span></span>
          </button>
        </li>
      </ul>
    {:else}
      {#if inbox.needsYou.length}
        <InboxSection {rail} id="inbox-needs-you" title={term("section", "needs_you") ?? "Needs you"} count={inbox.needsYou.length} tone="attention">
          {#each inbox.needsYou as item (item.key)}
            <li class="list-none" data-row-key={item.key} animate:flip={{ duration: motionMs(ROW_MS) }} in:motion.arrive|global={{ key: item.key }}>
              <InboxRow {rail} entry={agentEntry(item.key, item.agent, item.daemon, item.since)} need={item} {now} {reveal} selected={item.agent.id === selectedId}
                canReply={canReply(item.agent)} busy={sending} answer={answers[item.agent.id]?.prompt === item.needs.prompt_id ? answers[item.agent.id] : null}
                controls={agentOpen ? "client-detail" : undefined}
                onopen={() => onselectclient(item.agent.id)} onanswer={(choice) => answer(item, choice)} />
            </li>
          {/each}
        </InboxSection>
      {/if}
      {#if inbox.working.length}
        <InboxSection {rail} id="inbox-working" title={term("section", "working") ?? "Working"} count={inbox.working.length}>
          {#each inbox.working as entry (entry.key)}<li class="list-none" data-row-key={entry.key} animate:flip={{ duration: motionMs(ROW_MS) }} in:motion.arrive|global={{ key: entry.key }}>{@render row(entry)}</li>{/each}
        </InboxSection>
      {/if}
      {#if inbox.ready.length}
        <InboxSection {rail} id="inbox-ready" title={term("section", "ready") ?? "Ready"} count={inbox.ready.length}>
          {#each inbox.ready as entry (entry.key)}<li class="list-none" data-row-key={entry.key} animate:flip={{ duration: motionMs(ROW_MS) }} in:motion.arrive|global={{ key: entry.key }}>{@render row(entry)}</li>{/each}
        </InboxSection>
      {/if}
      {#if current === 0 && !sessionsUnavailable && !rail}
        {#if filtered}
          <StateBlock state="no-match" message="No conversations match" onClearFilters={hiddenNeeds ? undefined : resetFilters} />
        {:else if !(canReadRooms && liveRooms.loading)}
          <StateBlock state="empty" message={kind === "groups" ? "No group is online" : kind === "projects" ? "No project room is open" : "No agent is online"} action={onstart && showsAgents(kind) ? start : undefined} />
        {/if}
      {/if}
      {@render moreRooms(liveRooms, "live")}
      {#if canReadRooms && showsRooms(kind) && !liveRooms.loading && !liveRooms.enabled && !liveRooms.error && !rail}<p class="px-3 py-2 text-body-sm text-muted-foreground">Messaging is off.</p>{/if}

      <InboxSection {rail} id="inbox-recent" title={term("section", "recent") ?? "Recent"} count={recentOpen && !historyRooms.loading ? recent.length : undefined} open={recentOpen} ontoggle={() => onlist(recentOpen ? "current" : "recent")}>
        {#each recent as entry (entry.key)}<li class="list-none" data-row-key={entry.key} animate:flip={{ duration: motionMs(ROW_MS) }} in:motion.arrive|global={{ key: entry.key }}>{@render row(entry)}</li>{/each}
      </InboxSection>
      {#if recentOpen}
        {#if !recent.length && !rail && !(canReadRooms && historyRooms.loading)}<p class="px-3 pb-2 text-body-sm text-muted-foreground">{filtered ? "Nothing recent matches." : kind === "groups" ? "No other groups." : kind === "projects" ? "No closed project or host rooms." : "Nothing recent."}</p>{/if}
        {@render moreRooms(historyRooms, "recent")}
      {/if}
    {/if}
  </div>
</section>

{#snippet start()}<Button variant="outline" onclick={onstart}>Start agent</Button>{/snippet}

{#snippet row(entry: InboxEntry)}
  {#if entry.type === "agent"}
    <InboxRow {rail} {entry} {now} {reveal} selected={entry.agent.id === selectedId} controls={agentOpen ? "client-detail" : undefined} onopen={() => onselectclient(entry.agent.id)} />
  {:else}
    <InboxRow {rail} {entry} {now} {reveal} selected={entry.room.id === selectedRoom} onopen={() => onselectroom(entry.room.id)} />
  {/if}
{/snippet}

{#snippet moreRooms(rooms: RoomList, from: "live" | "recent")}
  {#if canReadRooms && showsRooms(kind)}
    {#if rooms.loading}<div class={rail ? "sr-only" : "px-3 py-2"}><StateBlock state="loading" rows={2} message="Loading rooms" /></div>{/if}
    {#if rooms.hasMore}
      {@const label = from === "live" ? "More rooms" : "More recent rooms"}
      <Button variant="ghost" size={rail ? "icon" : "sm"} class={rail ? "mx-auto flex" : "mb-2 ml-0.5"} aria-label={rail ? label : undefined} disabled={rooms.fetchingMore} onclick={() => onmorerooms(from)}>{#if rail}<EllipsisIcon class="h-4 w-4" />{:else}{label}{/if}</Button>
    {/if}
  {/if}
{/snippet}
