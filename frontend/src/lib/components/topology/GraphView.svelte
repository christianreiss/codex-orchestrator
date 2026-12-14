<script lang="ts">
  import { formatTime } from "#lib/utils/format.ts";
  /** The Graph view: the connection tree as a radial map or a list, with the conversation drawer beside it. */
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { StateBlock } from "#lib/components/page/index.ts";
  import DirectConversation from "#lib/components/agents/DirectConversation.svelte";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import type { ConversationHost } from "#lib/components/agents/conversation-host.svelte.ts";
  import { resolve } from '$app/paths';
  import { coordinationQuery, coordinationStateQuery } from '#lib/api/coordination.ts';
  import { authStore } from '#lib/stores/auth.ts';
  import { scopeGroups, projectDirectoryClouds } from '#lib/topology/scope-groups.ts';
  import ScopeChat from './ScopeChat.svelte';
  import TopologyGraph from "./TopologyGraph.svelte";
  import TopologyList from "./TopologyList.svelte";
  import type { AgentsView } from "./agents-view.svelte";

  /** `host` is the page's conversation host; in this view its selection is the drawer's conversation. */
  let { agents, host }: { agents: AgentsView; host: ConversationHost } = $props();
  const scopes = coordinationQuery();
  const coordination = coordinationStateQuery();
  let roomId = $state<string | null>(null);
  $effect(() => { if (agents.chatOpen) roomId = null; });
  const room = $derived(scopes.data?.rooms.find(r => r.id === roomId));
  // Host broadcasts use the complete room, independent of graph filters and
  // cloud grouping. No host membership is passed to the envelope generator.
  const hostRooms = $derived(!coordination.data?.enabled || !scopes.data?.enabled ? [] : scopes.data.rooms.filter(r => r.kind === 'host' && r.member_count > 1).sort((a, b) => a.title.localeCompare(b.title)));
  const groups = $derived(agents.grouping === 'connection' || !coordination.data?.enabled || !scopes.data?.enabled ? [] : scopeGroups(agents.visibleModel.agents.map(a => a.node), scopes.data.rooms, scopes.data.claims, 'project').filter(g => g.room));
  const palette = ['hsl(var(--primary))', 'hsl(var(--persona-claude))', 'hsl(var(--success))', 'hsl(var(--warning))', 'hsl(var(--muted-foreground))'];
  const clouds = $derived(projectDirectoryClouds(groups).map(cloud => ({ ...cloud, color: palette[groups.findIndex(g => g.id === cloud.scopeId) % palette.length] })));
  const topology = $derived(agents.topology);
  const stale = $derived(topology.isError && Boolean(topology.data));
  const updated = $derived(topology.data ? formatTime(topology.data.generated_at, { seconds: true }) || "—" : "—");
</script>

<!-- The drawer's drafts live in the page's conversation host, shared with Chats. -->
<DraftGuard preserveOnSamePath dirty={host.conversation.dirty} />

{#if topology.isError && !topology.data}
  <StateBlock state="error" cause={topology.error} message={`The topology could not be loaded. ${topology.error.message}`} onRetry={() => topology.refetch()} />
{:else if topology.isPending}
  <Skeleton class="h-[60vh] w-full" />
{:else}
  <p class="text-caption text-muted-foreground" aria-live="polite">
    {#if stale}<span class="text-warning">Showing the last good snapshot. </span>{/if}Updated {updated}
    {#if topology.data && !topology.data.server.communicator_enabled}
      · The connection (communicator) transport is off on this server, so every session connects directly.
    {/if}
  </p>

  <div class="my-2 flex flex-wrap items-center gap-2">
    <label for="scope-grouping" class="text-caption">Group clouds</label>
    <SimpleSelect id="scope-grouping" value={agents.grouping} onValueChange={(value) => (agents.grouping = value === "project" ? "project" : "connection")} options={[{ value: "connection", label: "None" }, { value: "project", label: "Same project + directory" }]} />
    <span class="text-body-sm" role="status">Agent coordination: {#if !$authStore.can('agent_messaging.read')}access restricted{:else if coordination.isPending}loading…{:else if coordination.isError}{coordination.data ? `${coordination.data.enabled ? 'Enabled' : 'Disabled'} (stale)` : 'unavailable'}{:else}{coordination.data?.enabled ? 'Enabled' : 'Disabled'}{/if}</span>
    <Button href={resolve("settings#agent-coordination")} size="sm" variant="outline">Agent coordination settings</Button>
    {#if coordination.isError}<Button size="sm" variant="outline" onclick={() => void coordination.refetch()}>Retry coordination status</Button>{/if}
  </div>
  {#if scopes.error}<StateBlock state="error" message="Project and host rooms could not be loaded. The connection graph remains available; coordination settings are separate." onRetry={() => void scopes.refetch()} />{/if}
  {#if hostRooms.length}
    <div class="mb-2 flex flex-wrap items-center gap-2" role="group" aria-label="Host group chats">
      <span class="text-caption text-muted-foreground">Host chats</span>
      {#each hostRooms as host (host.id)}
        <Button size="sm" variant="outline" class="max-w-full" title={host.title} onclick={() => { roomId = host.id; agents.chatOpen = false; }} aria-label={`Open ${host.title} · ${host.member_count} members, host chat`}><span class="min-w-0 truncate">{host.title}</span><span class="shrink-0">· {host.member_count}</span></Button>
      {/each}
    </div>
  {/if}
  {#if groups.length}
    <div class="mb-2 flex flex-wrap gap-2" aria-label="Scope groups">
      {#each groups as group, i (group.id)}
        <Button size="sm" variant="outline" onclick={() => { roomId = group.id; agents.chatOpen = false; }} aria-label={`Open ${group.title} · ${group.agents.length} agents, chat`}><span class="h-2 w-2 rounded-full" style:background={palette[i % palette.length]}></span>{group.title} · {group.agents.length}</Button>
      {/each}
    </div>
  {/if}
  <div class={agents.fullscreen ? "fixed inset-0 z-40 flex flex-col gap-2 bg-background p-4" : "flex min-h-0 flex-col"}>
    {#if agents.fullscreen}
      <div class="flex justify-end"><Button size="sm" variant="outline" onclick={() => (agents.fullscreen = false)}>Exit fullscreen</Button></div>
    {/if}
    <div class="relative min-h-0 flex-1 {(agents.chatOpen || room) ? 'lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(22rem,40%)] lg:gap-3' : ''}">
      <div class="relative min-w-0">
        <div class={agents.fullscreen ? "h-[calc(100dvh-6rem)] min-w-0" : "h-[62vh] min-h-[24rem] min-w-0 lg:h-[calc(100dvh-22rem)]"}>
          {#if agents.layout === "radial"}
            <TopologyGraph {clouds} bind:this={agents.graph} server={topology.data?.server} model={agents.visibleModel} selectedId={agents.selectedId} query={agents.search} onselect={(id) => agents.select(id)} stateOf={agents.stateOf} />
          {:else}
            <div class="h-full overflow-y-auto pr-1">
              <TopologyList model={agents.visibleModel} selectedId={agents.selectedId} query={agents.search} onselect={(id) => agents.select(id)} stateOf={agents.stateOf} />
            </div>
          {/if}
        </div>
      </div>
      {#if room}<aside class="absolute inset-0 z-10 min-h-0 bg-card lg:static" aria-label="Scope conversation">{#key room.id}<ScopeChat {room} claims={scopes.data?.claims ?? []} onclose={() => { roomId = null; }} />{/key}</aside>{/if}
      <aside class={agents.chatOpen ? "absolute inset-0 z-10 flex min-h-0 flex-col rounded-md border bg-card lg:static" : "hidden"} aria-label="Topology conversation">
        <div class="flex items-center justify-between border-b p-2">
          <span class="text-body font-medium">Conversation</span>
          <Button size="sm" variant="ghost" onclick={() => (agents.chatOpen = false)}>Close chat</Button>
        </div>
        {#if agents.chatOpen && host.selected && host.shown}
          <DirectConversation
            agent={host.shown}
            daemon={host.link(host.shown)}
            canRemoteManage={host.canRemoteManage}
            now={host.now}
            timings={host.timings}
            enabled={host.enabled}
            feedState={host.feedState}
            conversation={host.conversation}
            oninspect={(id) => agents.select(id)}
            onselect={(id) => (agents.chatId = id)}
            onclose={() => (agents.chatOpen = false)}
          />
        {:else if agents.chatOpen && host.missing}
          <p class="p-4 text-body-sm text-muted-foreground">Session unavailable.</p>
        {:else if agents.chatOpen && agents.chatId}
          <div class="p-4"><StateBlock state="loading" rows={3} message="Loading conversation" /></div>
        {/if}
      </aside>
    </div>
  </div>
{/if}
