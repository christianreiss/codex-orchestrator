<script lang="ts">
  /**
   * Agents (AGT-1): who needs me, who works on what, and talking to them. Chats and Graph are two looks at
   * the same agents under one header; both fill the panel.
   */
  import { MediaQuery } from "svelte/reactivity";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import Plus from "@lucide/svelte/icons/plus";
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import { PageShell, SegmentedControl } from "#lib/components/page/index.ts";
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
  import GraphView from "#lib/components/topology/GraphView.svelte";
  import { createAgentsView } from "#lib/components/topology/agents-view.svelte.ts";
  import { agentsDeepLink } from "#lib/legacy-admin-routes.ts";
  import { wsStatus } from "#lib/stores/ws-status.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { shownUrl } from "#lib/utils/url-filters.svelte.ts";

  const agents = createAgentsView();
  // One conversation host for both views: the Chats selection is the URL, the Graph's is its drawer.
  const host = createConversationHost(() => agents.view === "graph"
    ? (agents.chatOpen ? agents.chatId : null)
    : (page.url.searchParams.get("session") ?? page.url.searchParams.get("remote")));
  // The Graph says the Chats list's state words, from the same rows and daemon join (AGENTS-14).
  const rowById = $derived(new Map(host.join.rows.map((row) => [row.id, row])));
  agents.stateSource = () => ({ row: (id) => rowById.get(id), link: (row) => host.link(row), now: host.now });
  const chats = $derived(agents.view === "live");
  // Only counts that were read: none while loading, denied or failed (INT-6, AGENTS-15).
  const links = $derived(chats || !agents.topology.data ? null : { agents: agents.summary.agents, connections: agents.summary.communicators, quiet: agents.summary.stale, unattributed: agents.summary.unattributed });
  // One sentence over the same reads as the list (VRD-1); the Needs you count is the server's rule.
  const sessions = $derived(host.sessions);
  const verdict = $derived.by(() => {
    if (sessions.data) {
      // Chats says it itself, with the way to turn them on.
      if (sessions.data.enabled === false) return chats ? null : agentsVerdict({ status: "off" });
      const rows = sessions.data.sessions ?? [];
      return agentsVerdict({ status: "ok", needs: countNeedsOperator(rows), ...agentCounts(rows, host.now), links, list: chats ? listFacts : { roomsFailed: false, notSent: 0, current: $wsStatus === "open" && !sessions.isError } });
    }
    // Chats shows the failure itself (an error block or the "Couldn't refresh" strip), and a graph that failed too shows its own: said once.
    if (sessions.isError) return accessDenied(sessions.error) ? agentsVerdict({ status: "denied" }) : agentsVerdict({ status: "error", alerted: chats || agents.topology.isError });
    return agentsVerdict({ status: "pending" });
  });
  const canStart = $derived($authStore.can("agent_messaging.manage"));
  let listFacts = $state<ListFacts | null>(null);
  // Below lg an open conversation takes the whole page; the header stays for assistive technology.
  const narrow = new MediaQuery("max-width: 1023px");
  const conversationOpen = $derived(chats ? ["session", "remote", "room", "stream"].some((key) => page.url.searchParams.has(key)) : agents.drawerOpen);
  const fullscreen = $derived(!chats && agents.fullscreen);

  // Links to the retired Remote sessions view (`?view=remote`, `?host=<id>`,
  // `/clients?view=remote`) land on the list or open Start agent for the host.
  $effect(() => {
    const link = agentsDeepLink(new URLSearchParams(page.url.search));
    if (!link) return;
    const url = shownUrl();
    url.search = link.search.toString();
    void goto(url, { replace: true, reset: false });
    if (link.startHost !== null && host.canRemoteManage) agents.startAgent(link.startHost);
  });
  /** A started session opens as its row: Chats addresses it by its daemon session, the Graph drawer by id. */
  function started(id: string) {
    host.refresh();
    if (agents.view === "graph") return agents.openChat(id);
    const url = shownUrl();
    for (const key of ["room", "session", "list"]) url.searchParams.delete(key);
    url.searchParams.set("remote", id);
    void goto(url, { reset: false });
  }
</script>

<!-- Every draft of both views lives in the host; only leaving Agents asks. -->
<DraftGuard preserveOnSamePath dirty={host.dirty} />
<svelte:window onkeydown={(event) => { if (fullscreen && event.key === "Escape" && !event.defaultPrevented) agents.fullscreen = false; }} />

<PageShell
  title="Agents"
  verdict={conversationOpen && narrow.current ? null : verdict}
  flush
  inlineActions
  dense
  phoneVerdict={chats ? "hidden" : "lead"}
  class={cn("chat-workspace agents-chat h-full", conversationOpen && "max-lg:[&>header]:sr-only")}
>
  {#snippet actions()}
    <div class={cn("contents", conversationOpen && "max-lg:hidden")}>
      <SegmentedControl compact label="View" value={chats ? "live" : "graph"} onChange={(view) => agents.setView(view)} options={[
        { value: "live", label: "Chats" },
        { value: "graph", label: "Graph", hint: "Who is connected through which host" },
      ]} />
      {#if canStart}<Button class="max-sm:w-11 max-sm:px-0" aria-haspopup="dialog" aria-label="Start agent" onclick={() => agents.startAgent()}><Plus class="h-4 w-4" /><span class="max-sm:hidden">Start agent</span></Button>{/if}
    </div>
  {/snippet}

  <div class={cn("flex min-h-0 flex-1", fullscreen && "fixed inset-0 z-40 bg-background")}>
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      {#if chats}
        <AgentsWorkspace
          {host}
          bind:facts={listFacts}
          bind:search={agents.search}
          bind:engine={agents.engine}
          oninspect={(id) => agents.select(id)}
          onstart={host.canRemoteManage ? () => agents.startAgent() : undefined}
        />
      {:else}
        <GraphView {agents} {host} />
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
