<script lang="ts">
  /**
   * The end of setup. While the new host installs, its live steps; once it has synced, the command that
   * starts the first agent there, one per engine. An engine without a sign-in says so instead.
   */
  import { untrack } from "svelte";
  import { hostDetailQuery, hostEngines } from "#lib/api/hosts.ts";
  import { credentialStateOf, setupStatusQuery } from "#lib/api/setup.ts";
  import type { HostRegisterResponse } from "#lib/api/types.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import HostInstallProgress from "#lib/components/hosts/HostInstallProgress.svelte";
  import { Panel } from "#lib/components/page/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { ENGINE_META, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  type Props = { added: HostRegisterResponse; onReady: (fqdn: string) => void };
  let { added, onReady }: Props = $props();

  const fqdn = untrack(() => added.host.fqdn ?? "the host");
  const detail = hostDetailQuery(untrack(() => added.host.id));
  const setup = setupStatusQuery();
  const fleet = useFleetEngines();
  const host = $derived(detail.data?.host);
  const synced = $derived(Boolean(host && (host.last_refresh || host.claude_last_refresh || host.grok_last_refresh || host.kimi_last_refresh)));
  const engines = $derived((host ? hostEngines(host) : []).filter(isEngine).filter((engine) => $fleet.isEnabled(engine)));
  const needsSignIn = (engine: Engine): boolean => setup.data !== undefined && ["none", "failed"].includes(credentialStateOf(setup.data, engine));

  $effect(() => {
    if (synced) onReady(fqdn);
  });
</script>

<p class="sr-only" aria-live="polite">{#if synced}{fqdn} is ready.{/if}</p>
{#if synced}
  <div class="animate-arrive space-y-2">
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
