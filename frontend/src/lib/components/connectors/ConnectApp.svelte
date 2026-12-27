<script lang="ts">
  /** The chat apps to choose from; the opened one shows how to connect it. An app the limits leave out leads to them. */
  import type { Config, Connection } from "#lib/api/connectors.ts";
  import { SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import type { AppId, ChatApp } from "./connector-model.ts";
  import ConnectSteps from "./ConnectSteps.svelte";

  let { c, apps, connections }: { c: Config; apps: readonly ChatApp[]; connections: readonly Connection[] | undefined } = $props();
  let open = $state<AppId | null>(null);
</script>

<SettingsGroup id="connect" title="Connect an app">
  {#each apps as app (app.id)}
    {#if c.policy.providers[app.id]}
      <SettingsRow id="connect-{app.id}" engine={app.engine} label={app.name} bind:open={() => open === app.id, (next) => (open = next ? app.id : null)}>
        <ConnectSteps {app} {c} {connections} />
      </SettingsRow>
    {:else}
      <SettingsRow engine={app.engine} label={app.name} value="Not allowed" href={c.can_manage ? "#connector-apps" : undefined} />
    {/if}
  {/each}
</SettingsGroup>
