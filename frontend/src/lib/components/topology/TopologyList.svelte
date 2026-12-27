<script lang="ts">
  /** The connection tree as a list: every host with the agents it carries, in the words of the Chats list. */
  import ServerIcon from "@lucide/svelte/icons/server";
  import { MARK } from "#lib/components/agents/inbox-text.ts";
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import type { Presence } from "#lib/portal/types.ts";
  import { hostWrapperTarget, isWrapperBehind, wrapperRolloutQuery } from "#lib/api/wrapper-rollout.ts";
  import { isEngine } from "#lib/constants/engines.ts";
  import { ageLabel, communicatorLabel, matchesQuery, type GraphModel } from "#lib/topology/model.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { AgentsView } from "./agents-view.svelte";

  let { agents }: { agents: AgentsView } = $props();
  type AgentItem = GraphModel["agents"][number];
  type HostItem = GraphModel["communicators"][number];
  const rollout = wrapperRolloutQuery();

  const model = $derived(agents.visibleModel);
  const known = $derived(new Set(model.communicators.map((item) => item.node.id)));
  const found = $derived(model.agents.filter((item) => matchesQuery(item.node, agents.search)));
  /** A state or an engine is asked for: hosts without such an agent leave the list. */
  const narrowed = $derived(agents.status !== "all" || agents.engine !== "all");
  const hosts = $derived(model.communicators.map((item) => ({ item, children: found.filter((child) => child.node.association.parent_id === item.node.id) }))
    .filter(({ item, children }) => children.length > 0 || (!narrowed && matchesQuery(item.node, agents.search))));
  // A missing communicator is unknown parentage, not evidence of a direct route.
  const unplaced = $derived(found.filter((item) => !known.has(item.node.association.parent_id)));

  function hostWords({ node, ghost }: HostItem): string {
    const amount = `${node.agent_ids.length} ${node.agent_ids.length === 1 ? "agent" : "agents"}`;
    const target = hostWrapperTarget(rollout.data, node.host_id);
    // Version drift repairs itself when the host's agents are idle (AGENTS-12).
    return [ghost ? "Disconnected" : node.health === "stale" ? "Gone quiet" : node.health === "closing" ? "Closing" : "", amount, `cxx ${node.version}`, !ghost && isWrapperBehind(node.version, target) ? `updates to ${target} when idle` : ""].filter(Boolean).join(" · ");
  }
  const words = ({ node, ghost }: AgentItem) => (ghost ? "Ended" : node.association.state === "stale" ? `Quiet, last seen ${ageLabel(node.association.age_s)}` : agents.stateText(node));
  const toggle = (id: string) => agents.select(agents.selectedId === id ? null : id);
  const ROW = "flex w-full items-center gap-3 rounded-lg px-3 text-left outline-hidden transition-colors duration-operator hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-pressed:bg-accent";
</script>

{#snippet agentRow(item: AgentItem)}
  {@const node = item.node}
  {@const state = agents.stateOf(node)}
  {@const gone = item.ghost !== null || state === "offline" || state === "ended"}
  {@const needs = !item.ghost && agents.needsYou(node)}
  <li>
    <button type="button" class={cn(ROW, "min-h-13 py-1.5")} aria-pressed={agents.selectedId === node.id} onclick={() => toggle(node.id)}>
      {#if isEngine(node.engine)}<EngineAvatar engine={node.engine} presence={gone ? "offline" : (node.presence as Presence)} size="sm" mark={gone ? null : needs ? "attention" : (MARK[state] ?? null)} logo />{/if}
      <span class="min-w-0 flex-1">
        <span class={cn("block truncate text-body font-medium", gone && "text-muted-foreground")}>{node.name}</span>
        <span class="block truncate text-body-sm text-muted-foreground">{#if needs}<span class="font-medium text-warning">Needs you</span>{" · "}{/if}<span class={cn("tabular-nums", state === "working" && !gone && "font-medium text-primary")}>{words(item)}</span>{#if node.task_title}{" · "}{node.task_title}{/if}</span>
      </span>
      <span class="hidden max-w-[45%] truncate font-mono text-caption text-muted-foreground md:block">{node.cwd}</span>
    </button>
  </li>
{/snippet}

<div class="-mx-3 space-y-6">
  {#each hosts as { item, children } (item.node.id)}
    <section aria-label="Communicator {communicatorLabel(item.node)}">
      <button type="button" class={cn(ROW, "min-h-11 py-1.5")} aria-pressed={agents.selectedId === item.node.id} onclick={() => toggle(item.node.id)}>
        <span class="grid h-9 w-9 shrink-0 place-content-center rounded-md bg-secondary text-muted-foreground" aria-hidden="true"><ServerIcon class="h-4 w-4" /></span>
        <span class="min-w-0 flex-1">
          <span class="block break-words text-body font-semibold">{communicatorLabel(item.node)}</span>
          <span class={cn("block text-body-sm text-muted-foreground", item.node.health === "closing" && !item.ghost && "text-destructive")}>{hostWords(item)}</span>
        </span>
      </button>
      {#if children.length}<ul class="mt-0.5 space-y-0.5 sm:pl-6">{#each children as child (child.node.id)}{@render agentRow(child)}{/each}</ul>{/if}
    </section>
  {/each}

  {#if unplaced.length}
    <section aria-label="Agents with no established communicator">
      <h3 class="px-3 py-1.5 text-body font-semibold">Host connection unknown <span class="text-body-sm font-normal text-muted-foreground">No request has shown yet which connection carries them</span></h3>
      <ul class="space-y-0.5 sm:pl-6">{#each unplaced as child (child.node.id)}{@render agentRow(child)}{/each}</ul>
    </section>
  {/if}
</div>
