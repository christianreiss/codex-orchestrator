<script lang="ts">
  /** The Graph: who is connected through which host, as a map or a list, with a conversation beside it. */
  import HistoryIcon from "@lucide/svelte/icons/history";
  import { coordinationQuery, coordinationStateQuery } from "#lib/api/coordination.ts";
  import DirectConversation from "#lib/components/agents/DirectConversation.svelte";
  import type { ConversationHost } from "#lib/components/agents/conversation-host.svelte.ts";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { projectDirectoryClouds, scopeGroups } from "#lib/topology/scope-groups.ts";
  import { matchesQuery } from "#lib/topology/model.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import type { AgentsView } from "./agents-view.svelte";
  import GraphToolbar, { type GraphChat } from "./GraphToolbar.svelte";
  import ScopeChat from "./ScopeChat.svelte";
  import TopologyGraph from "./TopologyGraph.svelte";
  import TopologyList from "./TopologyList.svelte";

  /** `host` is the page's conversation host; in this view its selection is the conversation beside the graph. */
  let { agents, host }: { agents: AgentsView; host: ConversationHost } = $props();
  const topology = $derived(agents.topology);
  const scopes = coordinationQuery();
  const coordination = coordinationStateQuery();
  const rooms = $derived(coordination.data?.enabled && scopes.data?.enabled ? scopes.data.rooms : []);
  const room = $derived(scopes.data?.rooms.find((entry) => entry.id === agents.roomId));

  const PALETTE = ["info", "persona-claude", "persona-kimi", "persona-grok", "persona-codex"].map((token) => `hsl(var(--${token}))`);
  const projects = $derived(rooms.length ? scopeGroups(agents.visibleModel.agents.map((item) => item.node), rooms, scopes.data?.claims ?? [], "project").filter((group) => group.room) : []);
  const outlined = $derived(agents.grouping === "project" && agents.layout === "radial");
  const colorOf = (id: string) => PALETTE[projects.findIndex((group) => group.id === id) % PALETTE.length];
  const clouds = $derived(outlined ? projectDirectoryClouds(projects).map((cloud) => ({ ...cloud, project: projects.find((group) => group.id === cloud.scopeId)?.title ?? cloud.title, color: colorOf(cloud.scopeId) })) : []);
  // A host's chat reaches its whole room, whatever the filters hide.
  const chats = $derived<GraphChat[]>([
    ...rooms.filter((entry) => entry.kind === "host" && entry.member_count > 1).map((entry) => ({ id: entry.id, kind: "host" as const, title: entry.title, amount: entry.member_count })).sort((a, b) => a.title.localeCompare(b.title)),
    ...projects.map((group) => ({ id: group.id, kind: "project" as const, title: group.title, amount: group.agents.length, color: outlined ? colorOf(group.id) : undefined })),
  ]);

  const visible = $derived([...agents.visibleModel.communicators, ...agents.visibleModel.agents]);
  const connected = $derived(agents.model.communicators.length + agents.model.agents.length > 0);
  // The map dims what a search does not find; the list leaves it out.
  const nothingFound = $derived(agents.layout === "list" ? !visible.some((item) => matchesQuery(item.node, agents.search)) : visible.length === 0);
  const GUTTER = "px-[min(1rem,5vw)] md:px-6 lg:px-8";
  const STRIP = `flex shrink-0 flex-wrap items-center gap-x-3 border-b bg-muted py-1 text-body-sm text-muted-foreground ${GUTTER}`;
  const DRAWER = "absolute inset-0 z-10 min-h-0 flex-col bg-background lg:static lg:w-[clamp(22rem,40%,34rem)] lg:shrink-0 lg:border-l";
</script>

<!-- The drafts of the conversation beside the graph live in the page's conversation host, shared with Chats. -->
<DraftGuard preserveOnSamePath dirty={host.conversation.dirty} />

{#if topology.isError && !topology.data}
  <div class="{GUTTER} py-5"><StateBlock state="error" cause={topology.error} message={`Could not load the graph: ${topology.error.message}`} onRetry={() => topology.refetch()} busy={topology.isFetching} /></div>
{:else}
  <GraphToolbar {agents} {chats} onchat={(id) => agents.openRoom(id)} class={agents.drawerOpen ? "max-lg:hidden" : undefined} />
  {#if topology.isError}
    <div class={STRIP}>
      <HistoryIcon class="h-4 w-4 shrink-0" aria-hidden="true" />
      <p>Couldn't refresh · showing data from {formatTime(topology.data?.generated_at, { seconds: true }) || "the last load"}</p>
      <Button variant="ghost" size="sm" class="-ml-1.5 text-foreground" onclick={() => topology.refetch()} disabled={topology.isFetching}>Retry</Button>
    </div>
  {/if}
  {#if topology.data && !topology.data.server.communicator_enabled}
    <p class={cn(STRIP, "py-2")}>The communicator transport is off on this server, so every session connects directly.</p>
  {/if}
  {#if scopes.error}
    <div class={STRIP} role="alert">
      <p>Could not load the project and host rooms. The graph itself is complete.</p>
      <Button variant="ghost" size="sm" class="-ml-1.5 text-foreground" onclick={() => void scopes.refetch()} disabled={scopes.isFetching}>Retry rooms</Button>
    </div>
  {/if}
  <div class="relative flex min-h-0 flex-1">
    <div class="relative min-w-0 flex-1">
      {#if !topology.data}
        <!-- The guide circles of the map that is about to appear. -->
        <div class="grid h-full place-items-center overflow-hidden" role="status" aria-label="Loading connections">
          <span class="grid aspect-square w-[min(26rem,70%)] animate-pulse place-items-center rounded-full border motion-reduce:animate-none" aria-hidden="true"><span class="aspect-square w-3/5 rounded-full border"></span></span>
        </div>
      {:else if !connected}
        <div class="grid h-full place-content-center"><StateBlock state="empty" message="Nothing is connected right now" description="A host appears here as soon as an agent starts on it." /></div>
      {:else if nothingFound}
        <div class="grid h-full place-content-center"><StateBlock state="no-match" message="No agent matches" onClearFilters={() => agents.resetFilters()} /></div>
      {:else if agents.layout === "radial"}
        <TopologyGraph bind:this={agents.graph} {clouds} model={agents.visibleModel} selectedId={agents.selectedId} query={agents.search} onselect={(id) => agents.select(id)} stateOf={agents.stateOf} stateText={agents.stateText} needsYou={agents.needsYou} />
      {:else}
        <div class="h-full overflow-y-auto py-4 {GUTTER}">
          <TopologyList {agents} />
        </div>
      {/if}
    </div>
    {#if room}<aside class="{DRAWER} flex" aria-label="Scope conversation">{#key room.id}<ScopeChat {room} claims={scopes.data?.claims ?? []} onclose={() => (agents.roomId = null)} />{/key}</aside>{/if}
    <aside class="{DRAWER} {agents.chatOpen ? 'flex' : 'hidden'}" aria-label="Topology conversation">
      {#if agents.chatOpen && host.selected && host.shown}
        <DirectConversation
          agent={host.shown}
          daemon={host.link(host.shown)}
          canRemoteManage={host.canRemoteManage}
          now={host.now}
          enabled={host.enabled}
          feedState={host.feedState}
          conversation={host.conversation}
          closeLabel="Close chat"
          oninspect={(id) => agents.select(id)}
          onselect={(id) => (agents.chatId = id)}
          onclose={() => (agents.chatOpen = false)}
        />
      {:else if agents.chatOpen}
        <div class="grid flex-1 place-content-center">
          {#if host.missing}<StateBlock state="empty" message="This conversation is no longer listed" description="Its session ended a while ago." action={closeChat} />
          {:else}<div class="w-72"><StateBlock state="loading" rows={3} message="Loading conversation" /></div>{/if}
        </div>
      {/if}
    </aside>
  </div>
{/if}

{#snippet closeChat()}<Button variant="outline" onclick={() => (agents.chatOpen = false)}>Close chat</Button>{/snippet}
