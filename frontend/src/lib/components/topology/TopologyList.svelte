<script lang="ts">
  import EngineAvatar from "#lib/components/portal/EngineAvatar.svelte";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { hostWrapperTarget, isWrapperBehind, wrapperRolloutQuery } from "#lib/api/wrapper-rollout.ts";
  import { isEngine } from "#lib/constants/engines.ts";
  import { ageLabel, communicatorLabel, matchesQuery, type GraphModel } from "#lib/topology/model.ts";
  import type { Presence } from "#lib/portal/types.ts";
  import type { TopologyAgent } from "#lib/api/topology.ts";
  import { presenceState } from "#lib/topology/agent-state.ts";
  import { term } from "#lib/agents/vocabulary.ts";

  type Props = {
    model: GraphModel; selectedId: string | null; query?: string; onselect: (id: string | null) => void;
    /** An agent node's `agent_state` code: the Chats list's word (AGENTS-14). */
    stateOf?: (node: TopologyAgent) => string;
  };
  let { model, selectedId, query = "", onselect, stateOf = presenceState }: Props = $props();
  const rollout = wrapperRolloutQuery();

  const agentsByParent = $derived.by(() => {
    const map = new Map<string, typeof model.agents>();
    for (const item of model.agents) {
      const list = map.get(item.node.association.parent_id) ?? [];
      list.push(item);
      map.set(item.node.association.parent_id, list);
    }
    return map;
  });
  const unassigned = $derived(agentsByParent.get("server") ?? []);
  const known = $derived(new Set(model.communicators.map((c) => c.node.id)));
  // A missing communicator is unknown parentage, not evidence of a direct route.
  const orphans = $derived(model.agents.filter((a) => a.node.association.parent_id !== "server" && !known.has(a.node.association.parent_id)));
  const visible = (node: Parameters<typeof matchesQuery>[0]) => matchesQuery(node, query);
</script>

{#snippet agentRow(item: (typeof model.agents)[number])}
  {#if visible(item.node)}
    <li>
      <button
        type="button"
        class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body-sm hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        class:bg-accent={selectedId === item.node.id}
        aria-pressed={selectedId === item.node.id}
        onclick={() => onselect(selectedId === item.node.id ? null : item.node.id)}
      >
        {#if isEngine(item.node.engine)}<EngineAvatar engine={item.node.engine} presence={item.node.presence as Presence} size="xs" />{/if}
        <span class="min-w-0 flex-1 truncate font-medium">{item.node.name}</span>
        {#if item.ghost}<Badge variant="secondary">ended</Badge>
        {:else if item.node.association.state === "stale"}<Badge variant="outline" class="font-normal text-muted-foreground">quiet {ageLabel(item.node.association.age_s)}</Badge>
        {:else}<span class="text-caption text-muted-foreground">{term("agent_state", stateOf(item.node)) ?? item.node.presence}</span>{/if}
      </button>
    </li>
  {/if}
{/snippet}

<div class="space-y-4">
  {#each model.communicators as item (item.node.id)}
    {@const children = agentsByParent.get(item.node.id) ?? []}
    {#if visible(item.node) || children.some((child) => visible(child.node))}
      <section class="rounded-md border bg-card" aria-label="Communicator {communicatorLabel(item.node)}">
        <button
          type="button"
          class="flex w-full flex-wrap items-center gap-2 rounded-t-lg px-3 py-2 text-left hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          class:bg-accent={selectedId === item.node.id}
          aria-pressed={selectedId === item.node.id}
          onclick={() => onselect(selectedId === item.node.id ? null : item.node.id)}
        >
          <span class="font-semibold">{communicatorLabel(item.node)}</span>
          {#if item.ghost}<Badge variant="secondary">disconnected</Badge>
          {:else}<Badge variant={item.node.health === "live" ? "success" : item.node.health === "closing" ? "destructive" : "secondary"}>{item.node.health}</Badge>{/if}
          <span class="text-caption text-muted-foreground">cxx {item.node.version} · {children.length} agent{children.length === 1 ? "" : "s"}</span>
          <!-- Version drift repairs itself when the host's agents are idle: plain, not a warning (AGENTS-12). -->
          {#if !item.ghost && isWrapperBehind(item.node.version, hostWrapperTarget(rollout.data, item.node.host_id))}<Badge variant="outline" class="font-normal text-muted-foreground" title={`Behind cxx ${hostWrapperTarget(rollout.data, item.node.host_id)}; applies when its agents are idle`}>update pending</Badge>{/if}
        </button>
        {#if children.length > 0}<ul class="border-t p-1">{#each children as child (child.node.id)}{@render agentRow(child)}{/each}</ul>{/if}
      </section>
    {/if}
  {/each}

  {#if unassigned.length + orphans.length > 0}
    <section class="rounded-md border border-dashed bg-card" aria-label="Agents with no established communicator">
      <h3 class="px-3 py-2 text-body-sm font-semibold">Communicator not established <span class="font-normal text-muted-foreground">· no current parent evidence</span></h3>
      <ul class="border-t p-1">{#each [...unassigned, ...orphans] as child (child.node.id)}{@render agentRow(child)}{/each}</ul>
    </section>
  {/if}

  {#if model.communicators.length === 0 && model.agents.length === 0}
    <p class="rounded-md border bg-card p-4 text-body-sm text-muted-foreground">Nothing is connected to this server right now.</p>
  {/if}
</div>
