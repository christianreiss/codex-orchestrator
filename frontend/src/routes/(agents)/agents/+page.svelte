<script lang="ts">
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import Network from "@lucide/svelte/icons/network";
  import MessagesSquare from "@lucide/svelte/icons/messages-square";
  import Plus from "@lucide/svelte/icons/plus";
  import { PageShell, StatStrip } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { countNeedsOperator } from "#lib/agents/inbox.ts";
  import { agentCounts } from "#lib/components/dashboard/overview.ts";
  import { agentsVerdict, type ListFacts } from "#lib/components/agents/agents-verdict.ts";
  import { accessDenied } from "#lib/api/access-denied.ts";
  import AgentsWorkspace from "#lib/components/agents/AgentsWorkspace.svelte";
  import StartAgentSheet from "#lib/components/agents/StartAgentSheet.svelte";
  import { createConversationHost } from "#lib/components/agents/conversation-host.svelte.ts";
  import AgentInspector from "#lib/components/topology/AgentInspector.svelte";
  import AgentsToolbar from "#lib/components/topology/AgentsToolbar.svelte";
  import GraphView from "#lib/components/topology/GraphView.svelte";
  import { createAgentsView } from "#lib/components/topology/agents-view.svelte.ts";
  import { agentsDeepLink } from "#lib/legacy-admin-routes.ts";
  import { wsStatus } from "#lib/stores/ws-status.ts";
  import { cn } from "#lib/utils/cn.ts";

  const agents = createAgentsView();
  // One conversation host for both views: the Chats selection is the URL, the Graph's is its drawer.
  const host = createConversationHost(() => agents.view === "graph"
    ? (agents.chatOpen ? agents.chatId : null)
    : (page.url.searchParams.get("session") ?? page.url.searchParams.get("remote")));
  // The Graph says the Chats list's state words, from the same rows and daemon join (AGENTS-14).
  const rowById = $derived(new Map(host.join.rows.map((row) => [row.id, row])));
  agents.stateSource = () => ({ row: (id) => rowById.get(id), link: (row) => host.link(row), now: host.now });
  const summary = $derived(agents.summary);
  // Transport counts recover by themselves: plain numbers, no tones (C1, AGENTS-13).
  const stats = $derived([
    { label: "connections", value: summary.communicators, hint: "Connections are communicators" },
    { label: "agents", value: summary.agents },
    { label: "via a connection", value: summary.attributed },
    ...(summary.stale > 0 ? [{ label: "link quiet", value: summary.stale }] : []),
    { label: "parent unknown", value: summary.unattributed, hint: "No current communicator evidence; includes retained offline sessions, not proof of direct connections" },
  ]);
  const chats = $derived(agents.view === "live");
  // One sentence over the same reads as the list (VRD-1); the Needs you count is the server's rule.
  const sessions = $derived(host.sessions);
  const verdict = $derived.by(() => {
    if (sessions.data) {
      if (sessions.data.enabled === false) return agentsVerdict({ status: "off" });
      const rows = sessions.data.sessions ?? [];
      return agentsVerdict({ status: "ok", needs: countNeedsOperator(rows), ...agentCounts(rows, host.now), list: chats ? listFacts : { roomsFailed: false, notSent: 0, current: $wsStatus === "open" && !sessions.isError } });
    }
    // Chats shows the failure itself (an error block or the "Couldn't refresh" strip): said once.
    if (sessions.isError) return accessDenied(sessions.error) ? agentsVerdict({ status: "denied" }) : agentsVerdict({ status: "error", alerted: chats });
    return agentsVerdict({ status: "pending" });
  });
  const canStart = $derived($authStore.can("agent_messaging.manage"));
  let listFacts = $state<ListFacts | null>(null);
  // On a phone an open conversation takes the whole screen.
  const conversationOpen = $derived(chats && ["session", "remote", "room"].some((key) => page.url.searchParams.has(key)));

  // Links to the retired Remote sessions view (`?view=remote`, `?host=<id>`,
  // `/clients?view=remote`) land on the list or open Start agent for the host.
  $effect(() => {
    const link = agentsDeepLink(new URLSearchParams(page.url.search));
    if (!link) return;
    const url = new URL(page.url.href);
    url.search = link.search.toString();
    void goto(url, { replace: true, reset: false });
    if (link.startHost !== null && host.canRemoteManage) agents.startAgent(link.startHost);
  });
  /** A started session opens as its row: Chats addresses it by its daemon session, the Graph drawer by id. */
  function started(id: string) {
    host.refresh();
    if (agents.view === "graph") { agents.chatId = id; agents.chatOpen = true; return; }
    const url = new URL(page.url.href);
    for (const key of ["room", "session", "list"]) url.searchParams.delete(key);
    url.searchParams.set("remote", id);
    void goto(url, { reset: false });
  }
</script>

<PageShell
  title="Agents"
  {verdict}
  inlineActions
  dense={chats}
  phoneVerdict={chats ? "hidden" : "lead"}
  class={cn(chats && "chat-workspace agents-chat h-full gap-2", conversationOpen && "max-lg:[&>header]:sr-only")}
  width="wide"
>
  {#snippet actions()}
    <!-- One view switch, as a page action: Chats is the page, Graph the topology (NAV-4). -->
    <Button variant="outline" class="max-sm:w-11 max-sm:px-0" aria-label={chats ? "Show graph" : "Show chats"} aria-pressed={!chats} onclick={() => agents.setView(chats ? "graph" : "live")}>
      {#if chats}<Network class="h-4 w-4" />{:else}<MessagesSquare class="h-4 w-4" />{/if}<span class="max-sm:hidden">{chats ? "Graph" : "Chats"}</span>
    </Button>
    <!-- On a phone in Chats the list's one "+" menu starts agents (P2-16); the Graph, and Chats while the
         list is loading or failed (no list, no menu), keep this button. -->
    {#if canStart}<Button class={cn("max-sm:w-11 max-sm:px-0", chats && host.canRemoteManage && sessions.data && "max-sm:hidden")} aria-haspopup="dialog" aria-label="Start agent" onclick={() => agents.startAgent()}><Plus class="h-4 w-4" /><span class="max-sm:hidden">Start agent</span></Button>{/if}
  {/snippet}
  {#if !chats}
    <div class={conversationOpen ? "max-lg:hidden" : ""}>
      <AgentsToolbar {agents} />
    </div>
  {/if}

  <div class={cn("lg:flex lg:gap-4", chats ? "flex min-h-0 flex-1" : "lg:items-start")}>
    <!-- Below lg the inspector is a fixed bottom card (max 55dvh): reserve room so content can scroll clear of it. -->
    <div class={cn("min-w-0 flex-1", chats ? "flex min-h-0 flex-col" : "space-y-4", agents.selectedItem && "max-lg:pb-[55dvh]")}>
      {#if agents.view === "graph"}
        <!-- Only counts that were read: no zeros while loading, denied or failed (INT-6, AGENTS-15). -->
        {#if agents.topology.data}<StatStrip items={stats} />{/if}
        <GraphView {agents} {host} />
      {:else}
        <AgentsWorkspace
          {host}
          bind:facts={listFacts}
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
  <StartAgentSheet bind:open={agents.startOpen} hostId={agents.startHost} hosts={host.daemonHosts.data?.hosts ?? []}
    stale={host.daemonHosts.isError || !host.daemonHosts.dataUpdatedAt} onrefresh={() => void host.daemonHosts.refetch()}
    refreshing={host.daemonHosts.isFetching} onstarted={started} />
{/if}
