<script lang="ts" module>
  /** A host's or a project's room, as the Graph offers it. */
  export type GraphChat = { id: string; kind: "host" | "project"; title: string; amount: number; color?: string };
</script>

<script lang="ts">
  /** The Graph's one control row: find a node, narrow the picture, map or list, the group chats and the tools of the map. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import LocateFixedIcon from "@lucide/svelte/icons/locate-fixed";
  import Maximize2Icon from "@lucide/svelte/icons/maximize-2";
  import MessagesSquareIcon from "@lucide/svelte/icons/messages-square";
  import Minimize2Icon from "@lucide/svelte/icons/minimize-2";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import { FilterMenu, FilterOptions, IconAction, SegmentedControl, Toolbar } from "#lib/components/page/index.ts";
  import { Button, buttonVariants } from "#lib/components/ui/button/index.ts";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { agentSessionKeys } from "#lib/api/agentSessions.ts";
  import { coordinationStateQuery } from "#lib/api/coordination.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { updatesMissing } from "#lib/stores/ws-status.ts";
  import { AGENT_STATE_ORDER } from "#lib/topology/agent-state.ts";
  import { matchesQuery } from "#lib/topology/model.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatTime } from "#lib/utils/format.ts";
  import type { AgentsView } from "./agents-view.svelte";

  type Props = { agents: AgentsView; chats: GraphChat[]; onchat: (id: string) => void; class?: string };
  let { agents, chats, onchat, class: className }: Props = $props();

  const client = useQueryClient();
  const fleet = useFleetEngines();
  const coordination = coordinationStateQuery();
  const all = $derived(agents.model.agents.filter((item) => !item.ghost));
  const amountOf = (state: string) => all.filter((item) => agents.stateOf(item.node) === state).length;
  // The list's state words, in its order; only those somebody is in (AGENTS-14).
  const statuses = $derived(AGENT_STATE_ORDER.filter((state) => amountOf(state) > 0 || agents.status === state));
  const hosts = $derived([...new Map([...agents.model.communicators, ...agents.model.agents].map((item) => [item.node.host_id, item.node.host]))]);
  const found = $derived(agents.visibleModel.agents.filter((item) => !item.ghost && matchesQuery(item.node, agents.search)).length);
  const coordinationWord = $derived.by(() => {
    if (!$authStore.can("agent_messaging.read")) return "access restricted";
    if (coordination.isPending) return "loading…";
    const word = coordination.data?.enabled ? "Enabled" : "Disabled";
    if (coordination.isError) return coordination.data ? `${word} (stale)` : "unavailable";
    return word;
  });

  let refreshing = $state(false);
  async function refresh() {
    refreshing = true;
    for (const queryKey of [agentSessionKeys.all, ["host-daemons"], ["daemon-sessions"]]) void client.invalidateQueries({ queryKey });
    await agents.topology.refetch();
    refreshing = false;
  }
  const tools = $derived([
    ...(agents.selectedId && agents.layout === "radial" ? [{ label: "Center selection", Icon: LocateFixedIcon, run: () => agents.graph?.centerSelection() }] : []),
    { label: agents.fullscreen ? "Exit fullscreen" : "Fullscreen", Icon: agents.fullscreen ? Minimize2Icon : Maximize2Icon, run: () => (agents.fullscreen = !agents.fullscreen) },
    // Live views keep themselves current (No polling): a refresh is offered only while they cannot.
    ...($updatesMissing || refreshing ? [{ label: "Refresh agents", Icon: RefreshCwIcon, run: () => void refresh() }] : []),
  ]);
  const QUIET = cn(buttonVariants({ variant: "ghost", size: "icon" }), "text-muted-foreground hover:text-foreground pointer-coarse:size-11");
</script>

<!-- Its own width decides, not the window's: a conversation, the details or Chatty may stand beside it. -->
<div class={cn("@container shrink-0 border-b px-[min(1rem,5vw)] py-2 md:px-6 lg:px-8", className)}>
<Toolbar
  bind:search={agents.search}
  searchPlaceholder="Find a node"
  count={agents.filtersActive ? `${found} of ${all.length} agents` : undefined}
  filtersActive={agents.filtersActive}
  onClearFilters={() => agents.resetFilters()}
  class="@max-xl:[&>div:first-child]:min-w-24"
>
  {#snippet filters()}
    <FilterMenu active={agents.filterCount}>
      <FilterOptions label="Status" value={agents.status} onChange={(value) => (agents.status = value)} options={[{ value: "all", label: "All statuses", amount: all.length }, ...statuses.map((state) => ({ value: state as string, label: term("agent_state", state) ?? state, amount: amountOf(state) }))]} />
      <div class="space-y-2 border-t pt-4">
        {#if $fleet.enabled.length > 1 || agents.engine !== "all"}
          {@render choice("Engine", agents.engine, (value) => (agents.engine = value as typeof agents.engine), [{ value: "all", label: "All engines" }, ...$fleet.enabled.map((engine) => ({ value: engine, label: engineLabel(engine) }))])}
        {/if}
        {@render choice("Host", agents.host, (value) => (agents.host = value), [{ value: "all", label: "All hosts" }, ...hosts.map(([id, host]) => ({ value: String(id), label: host }))])}
      </div>
      {#if agents.layout === "radial"}
        <div class="flex gap-2.5 border-t pt-4">
          <Checkbox id="graph-outline" class="mt-0.5" checked={agents.grouping === "project"} onCheckedChange={(on) => (agents.grouping = on ? "project" : "connection")} />
          <div class="min-w-0">
            <label class="block cursor-pointer text-body pointer-coarse:pt-2" for="graph-outline">Outline agents in the same project and directory</label>
            <p class="mt-1 flex flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground"><span role="status">Agent coordination: {coordinationWord}</span><a class="link" href={resolve("settings#agent-coordination")} aria-label="Agent coordination settings">Settings</a></p>
            {#if coordination.isError}<Button variant="ghost" size="sm" class="-ml-2.5" onclick={() => void coordination.refetch()}>Retry coordination status</Button>{/if}
          </div>
        </div>
      {/if}
    </FilterMenu>
    <SegmentedControl compact label="Layout" value={agents.layout} onChange={(next) => (agents.layout = next)} options={[{ value: "radial", label: "Radial" }, { value: "list", label: "List" }]} />
  {/snippet}
  {#snippet actions()}
    <div class="hidden items-center gap-0.5 @xl:flex">
      {#if chats.length}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger class={QUIET} aria-label="Group chats" title="Group chats"><MessagesSquareIcon class="h-4 w-4" /></DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" class="w-72">{@render chatItems()}</DropdownMenu.Content>
        </DropdownMenu.Root>
      {/if}
      {#each tools as tool (tool.label)}
        <IconAction label={tool.label} tip={tool.label === "Refresh agents" && agents.topology.data ? updated : undefined} onclick={tool.run}><tool.Icon class={tool.label === "Refresh agents" && refreshing ? "animate-spin motion-reduce:animate-none" : ""} /></IconAction>
      {/each}
    </div>
    <DropdownMenu.Root>
      <DropdownMenu.Trigger class={cn(QUIET, "@xl:hidden")} aria-label="Graph actions" title="Graph actions"><EllipsisIcon class="h-4 w-4" /></DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="w-72">
        {#each tools as tool (tool.label)}<DropdownMenu.Item class="pointer-coarse:min-h-11" onclick={tool.run}><tool.Icon />{tool.label}</DropdownMenu.Item>{/each}
        {#if chats.length}<DropdownMenu.Separator />{@render chatItems()}{/if}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  {/snippet}
</Toolbar>
</div>

{#snippet choice(label: string, value: string, onchange: (value: string) => void, options: Array<{ value: string; label: string }>)}
  <div class="flex items-center justify-between gap-3">
    <label class="text-body" for="graph-{label}">{label}</label>
    <SimpleSelect id="graph-{label}" class="max-w-52" {value} onValueChange={onchange} {options} />
  </div>
{/snippet}

{#snippet updated()}Refresh agents · updated {formatTime(agents.topology.data?.generated_at, { seconds: true }) || "—"}{/snippet}

{#snippet chatItems()}
  {#each [{ kind: "host", label: "Everyone on a host" }, { kind: "project", label: "Everyone on a project" }] as section (section.kind)}
    {@const entries = chats.filter((chat) => chat.kind === section.kind)}
    {#if entries.length}
      <DropdownMenu.Group>
        <DropdownMenu.Label>{section.label}</DropdownMenu.Label>
        {#each entries as chat (chat.id)}
          <DropdownMenu.Item class="pointer-coarse:min-h-11" title={chat.title} aria-label={`Open ${chat.title} · ${chat.amount} ${chat.kind === "host" ? "members, host chat" : "agents, chat"}`} onclick={() => onchat(chat.id)}>
            {#if chat.color}<span class="h-2 w-2 shrink-0 rounded-full" style:background={chat.color} aria-hidden="true"></span>{/if}
            <span class="min-w-0 flex-1 truncate">{chat.title}</span><span class="text-body-sm tabular-nums text-muted-foreground">{chat.amount}</span>
          </DropdownMenu.Item>
        {/each}
      </DropdownMenu.Group>
    {/if}
  {/each}
{/snippet}
