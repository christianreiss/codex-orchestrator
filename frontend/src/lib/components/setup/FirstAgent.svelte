<script lang="ts">
  /**
   * The end of setup. While the new host installs, its live steps; once it has synced, the command that
   * starts the first agent there, one per engine; and as soon as one has arrived, that agent. An engine
   * without a sign-in says so instead of its command.
   */
  import { untrack } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import { agentSessionsQueryOptions, type AgentSessionRow, type AgentSessionsResponse } from "#lib/api/agentSessions.ts";
  import { hostDetailQuery, hostEngines } from "#lib/api/hosts.ts";
  import { credentialStateOf, setupStatusQuery } from "#lib/api/setup.ts";
  import type { HostRegisterResponse } from "#lib/api/types.ts";
  import { isWorking, liveness } from "#lib/agents/liveness.ts";
  import { term } from "#lib/agents/vocabulary.ts";
  import { agentName } from "#lib/components/agents/session-text.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import HostInstallProgress from "#lib/components/hosts/HostInstallProgress.svelte";
  import { Panel } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { ENGINE_META, engineLabel, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";

  type Props = { added: HostRegisterResponse; onReady: (fqdn: string) => void; onAgent: (agent: AgentSessionRow | null) => void };
  let { added, onReady, onAgent }: Props = $props();

  const fqdn = untrack(() => added.host.fqdn ?? "the host");
  const detail = hostDetailQuery(untrack(() => added.host.id));
  const setup = setupStatusQuery();
  const fleet = useFleetEngines();
  const host = $derived(detail.data?.host);
  const synced = $derived(Boolean(host && (host.last_refresh || host.claude_last_refresh || host.grok_last_refresh || host.kimi_last_refresh)));
  const engines = $derived((host ? hostEngines(host) : []).filter(isEngine).filter((engine) => $fleet.isEnabled(engine)));
  const needsSignIn = (engine: Engine): boolean => setup.data !== undefined && ["none", "failed"].includes(credentialStateOf(setup.data, engine));

  // A connecting agent refreshes the list by itself. While Agent sessions is off nobody appears, and the commands stand.
  const sessions = createQuery<AgentSessionsResponse>(() => ({ ...agentSessionsQueryOptions(), enabled: synced && $authStore.can("agent_portal.read") }));
  /** The first one that came, so a second agent does not take over the title. */
  const agent = $derived((synced ? sessions.data?.sessions ?? [] : []).filter((row) => row.host_id === added.host.id && liveness(row) === "live").sort((a, b) => a.started_at.localeCompare(b.started_at))[0] ?? null);

  $effect(() => {
    if (synced) onReady(fqdn);
  });
  $effect(() => { onAgent(agent); });
  // The commands go when the agent comes; a focus on one of them goes to the title.
  let commands = $state<HTMLElement>();
  $effect.pre(() => {
    if (agent && untrack(() => commands)?.contains(document.activeElement)) document.getElementById("setup-heading")?.focus();
  });
</script>

<p class="sr-only" aria-live="polite">{#if agent}{agentName(agent)} is there.{:else if synced}{fqdn} is ready.{/if}</p>
{#if agent}
  <div class="animate-arrive">
    <Panel>
      <div class="flex min-h-14 items-center gap-3 px-4 py-2">
        <EngineMark engine={agent.engine} class="h-5 w-5" />
        <span class="min-w-0 flex-1 text-body font-medium">{engineLabel(agent.engine)}</span>
        {#if isWorking(agent)}<span class="flex items-center gap-2 text-body-sm text-muted-foreground">Working<span class="live-dot" aria-hidden="true"></span></span>
        {:else}<span class="text-body-sm text-muted-foreground">{term("agent_state", "ready")}</span>{/if}
      </div>
    </Panel>
  </div>
{:else if synced}
  <div bind:this={commands} class="animate-arrive space-y-2">
    <p class="text-body-sm font-medium">Run on the host</p>
    <Panel as="ul">
      {#each engines as engine (engine)}
        {@const { label, command } = ENGINE_META[engine]}
        <li class="flex min-h-14 items-center gap-3 px-4 py-2">
          <EngineMark {engine} class="h-5 w-5" />
          <span class="text-body font-medium">{label}</span>
          {#if needsSignIn(engine)}
            <span class="ml-auto text-body-sm text-muted-foreground">Needs a sign-in first</span>
          {:else}
            <code class="ml-auto font-mono text-body">{command}</code>
            <CopyButton value={command} subject="{label} command" variant="ghost" size="icon-sm" />
          {/if}
        </li>
      {/each}
    </Panel>
  </div>
{:else}
  <HostInstallProgress hostId={added.host.id} {fqdn} installer={added.installer} />
{/if}
