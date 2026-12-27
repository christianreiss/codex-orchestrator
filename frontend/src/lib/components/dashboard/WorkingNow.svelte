<script lang="ts">
  /**
   * Who works right now, and what each said last (its task until it says something): the live agents
   * in a turn, the longest running first. A turn's time counts on its own; the row opens the
   * conversation. Agents that wait for the operator are in Needs you, not here.
   */
  import { flip } from "svelte/animate";
  import { fade } from "svelte/transition";
  import { resolve } from "$app/paths";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { elapsed, hostShort, lastMessage } from "#lib/components/agents/inbox-text.ts";
  import { agentName } from "#lib/components/agents/session-text.ts";
  import { Panel } from "#lib/components/page/index.ts";
  import type { AgentSessionRow } from "#lib/api/agentSessions.ts";
  import { needsOperatorListed } from "#lib/agents/inbox.ts";
  import { isWorking } from "#lib/agents/liveness.ts";
  import { motionMs } from "#lib/utils/motion.ts";

  let { sessions }: { sessions: readonly AgentSessionRow[] } = $props();
  const SHOWN = 6;

  let now = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => { now = Date.now(); }, 1_000);
    return () => clearInterval(timer);
  });
  const since = (row: AgentSessionRow) => (row.active_turn_started_at ? Date.parse(row.active_turn_started_at) : NaN);
  const working = $derived(sessions.filter((row) => isWorking(row, null, now) && !needsOperatorListed(row)).sort((a, b) => (since(a) || Infinity) - (since(b) || Infinity)));
  const rest = $derived(working.length - SHOWN);
</script>

{#if working.length}
  <Panel as="ul" label="Working now">
    {#each working.slice(0, SHOWN) as row (row.id)}
      {@const line = lastMessage(row)}
      <li class="relative flex items-center gap-3 px-4 py-2.5 transition-colors hover:bg-muted/60" animate:flip={{ duration: motionMs(220) }} in:fade={{ duration: motionMs(180) }}>
        <EngineMark engine={row.engine} class="h-4 w-4" />
        <!-- With large text the time moves under the name instead of squeezing it. -->
        <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
          <div class="min-w-0 flex-1 basis-32">
            <p class="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <a href={resolve(`agents?session=${encodeURIComponent(row.id)}`)} class="max-w-full truncate rounded-sm text-body font-medium outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring">{agentName(row)}</a>
              {#if row.host}<span class="shrink-0 text-caption text-muted-foreground">{hostShort(row.host)}</span>{/if}
            </p>
            <!-- One cell for both lines, so a new one fades in where the last one goes. -->
            {#if line}<div class="grid grid-cols-1 text-body-sm text-muted-foreground">{#key line}<p class="col-start-1 row-start-1 truncate" title={line} transition:fade={{ duration: motionMs(180) }}>{line}</p>{/key}</div>{/if}
          </div>
          {#if Number.isFinite(since(row))}<span class="shrink-0 text-caption tabular-nums text-muted-foreground">{elapsed(now - since(row))}</span>{/if}
        </div>
        <span class="live-dot" aria-hidden="true"></span>
      </li>
    {/each}
    {#if rest > 0}<li><a href={resolve("agents")} class="block px-4 py-2.5 text-body-sm text-muted-foreground outline-hidden transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">{rest} more</a></li>{/if}
  </Panel>
{:else}
  <p class="text-body text-muted-foreground">No agent is working right now.</p>
{/if}
