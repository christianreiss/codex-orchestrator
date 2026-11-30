<script lang="ts">
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { PageShell, StatStrip } from "$lib/components/page";
  import AgentsWorkspace from "$lib/components/agents/AgentsWorkspace.svelte";
  import StartAgentSheet from "$lib/components/agents/StartAgentSheet.svelte";
  import { createConversationHost } from "$lib/components/agents/conversation-host.svelte";
  import AgentInspector from "$lib/components/topology/AgentInspector.svelte";
  import AgentsToolbar from "$lib/components/topology/AgentsToolbar.svelte";
  import GraphView from "$lib/components/topology/GraphView.svelte";
  import { createAgentsView } from "$lib/components/topology/agents-view.svelte";
  import { agentsDeepLink } from "$lib/legacy-admin-routes";
  import { wsStatus } from "$lib/stores/ws-status";
  import { cn } from "$lib/utils/cn";

  const agents = createAgentsView();
  // One conversation host for both views: the Chats selection is the URL, the Graph's is its drawer.
  const host = createConversationHost(() => agents.view === "graph"
    ? (agents.chatOpen ? agents.chatId : null)
    : (page.url.searchParams.get("session") ?? page.url.searchParams.get("remote")));
  const summary = $derived(agents.summary);
  const stats = $derived([
    { label: "connections", value: summary.communicators, hint: "Connections are communicators" },
    { label: "agents", value: summary.agents },
    { label: "via a connection", value: summary.attributed, tone: "success" as const },
    ...(summary.stale > 0 ? [{ label: "link quiet", value: summary.stale, tone: "warning" as const }] : []),
    { label: "parent unknown", value: summary.unattributed, hint: "No current communicator evidence; includes retained offline sessions, not proof of direct connections" },
  ]);
  const chats = $derived(agents.view === "live");
  // On a phone an open conversation takes the whole screen.
  const conversationOpen = $derived(chats && ["session", "remote", "room"].some((key) => page.url.searchParams.has(key)));

  // Links to the retired Remote sessions view (`?view=remote`, `?host=<id>`,
  // `/clients?view=remote`) land on the list or open Start agent for the host.
  $effect(() => {
    const link = agentsDeepLink(page.url.searchParams);
    if (!link) return;
    const url = new URL(page.url);
    url.search = link.search.toString();
    void goto(url, { replaceState: true, keepFocus: true, noScroll: true });
    if (link.startHost !== null && host.canRemoteManage) agents.startAgent(link.startHost);
  });
  /** A started session opens as its row: Chats addresses it by its daemon session, the Graph drawer by id. */
  function started(id: string) {
    host.refresh();
    if (agents.view === "graph") { agents.chatId = id; agents.chatOpen = true; return; }
    const url = new URL(page.url);
    for (const key of ["room", "session", "list"]) url.searchParams.delete(key);
    url.searchParams.set("remote", id);
    void goto(url, { keepFocus: true, noScroll: true });
  }
</script>

<PageShell
  title="Agents"
  description={chats ? undefined : "Who is running, what they are working on, and how each one connects to the server."}
  class={cn(chats && "chat-workspace agents-chat h-full gap-2", conversationOpen && "max-lg:[&>header]:sr-only")}
  width="wide"
>
  <div class={conversationOpen ? "max-lg:hidden" : ""}>
    <AgentsToolbar {agents} />
  </div>

  <div class={cn("lg:flex lg:gap-4", chats ? "flex min-h-0 flex-1" : "lg:items-start")}>
    <!-- Below lg the inspector is a fixed bottom card (max 55dvh): reserve room so content can scroll clear of it. -->
    <div class={cn("min-w-0 flex-1", chats ? "flex min-h-0 flex-col" : "space-y-4", agents.selectedItem && "max-lg:pb-[55dvh]")}>
      {#if agents.view === "graph"}
        <StatStrip items={stats} />
        <GraphView {agents} {host} />
      {:else}
        <AgentsWorkspace
          {host}
          bind:search={agents.search}
          bind:engine={agents.engine}
          oninspect={(id) => agents.select(id)}
          onstart={host.canRemoteManage ? () => agents.startAgent() : undefined}
        />
      {/if}
    </div>
    <AgentInspector {agents} />
  </div>
</PageShell>

{#if host.canRemoteManage}
  <StartAgentSheet bind:open={agents.startOpen} hostId={agents.startHost} hosts={host.daemonHosts.current.data?.hosts ?? []}
    stale={host.daemonHosts.current.isError || !host.daemonHosts.current.dataUpdatedAt || $wsStatus !== "open"} onstarted={started} />
{/if}
