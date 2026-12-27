<script lang="ts">
  /** The agents of this host that are there now: who needs you, who works, who is ready. A row opens its conversation. */
  import { flip } from "svelte/animate";
  import { fade } from "svelte/transition";
  import { resolve } from "$app/paths";
  import { agentSessionsQuery, type AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { needsOperatorListed } from "#lib/agents/inbox.ts";
  import { isWorking, liveness } from "#lib/agents/liveness.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { elapsed } from "#lib/components/agents/inbox-text.ts";
  import { agentName } from "#lib/components/agents/session-text.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { MoreLink, Panel, Section } from "#lib/components/page/index.ts";
  import { motionMs } from "#lib/utils/motion.ts";

  let { hostId, now }: { hostId: number; now: number } = $props();
  const SHOWN = 6;

  const query = agentSessionsQuery();
  const state = (row: AgentSessionRow) => (needsOperatorListed(row) ? 0 : isWorking(row, null, now) ? 1 : 2);
  const rows = $derived((query.data?.sessions ?? []).filter((row) => row.host_id === hostId && liveness(row) === "live").sort((a, b) => state(a) - state(b) || agentName(a).localeCompare(agentName(b))));
  const doing = (row: AgentSessionRow) => row.task_title || row.work.task?.split("\n")[0] || row.preview?.summary || "";
  const since = (row: AgentSessionRow) => (row.active_turn_started_at ? Date.parse(row.active_turn_started_at) : NaN);
</script>

{#if rows.length}
  <Section title="Agents here">
    {#snippet actions()}<MoreLink href={resolve("agents")} label="All agents" />{/snippet}
    <Panel as="ul" label="Agents on this host">
      {#each rows.slice(0, SHOWN) as row (row.id)}
        {@const kind = state(row)}
        <li class="relative flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-muted" animate:flip={{ duration: motionMs(220) }} in:fade={{ duration: motionMs(180) }}>
          <EngineMark engine={row.engine} />
          <!-- With large text the state moves under the name instead of squeezing it. -->
          <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5">
            <div class="min-w-0 flex-1 basis-32">
              <a href={resolve(`agents?session=${encodeURIComponent(row.id)}`)} class="block truncate rounded-sm text-body font-medium outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring">{agentName(row)}</a>
              {#if doing(row)}<p class="truncate text-body-sm text-muted-foreground" title={doing(row)}>{doing(row)}</p>{/if}
            </div>
            {#if kind === 0}<span class="shrink-0 text-body-sm font-medium text-warning">Needs you</span>
            {:else if kind === 1}<span class="flex shrink-0 items-center gap-2 text-body-sm tabular-nums text-muted-foreground">{Number.isFinite(since(row)) ? elapsed(now - since(row)) : "Working"}<span class="live-dot" aria-hidden="true"></span></span>
            {:else}<span class="shrink-0 text-body-sm text-muted-foreground">{term("agent_state", "ready")}</span>{/if}
          </div>
        </li>
      {/each}
      {#if rows.length > SHOWN}<li><a href={resolve("agents")} class="block px-4 py-2.5 text-body-sm text-muted-foreground outline-hidden transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">{rows.length - SHOWN} more</a></li>{/if}
    </Panel>
  </Section>
{/if}
