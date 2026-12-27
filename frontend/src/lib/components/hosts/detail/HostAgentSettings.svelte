<script lang="ts">
  /** How agents work on this host: starting them from here, their extra rules and their tools. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { ReadOnly, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { createAgentsVersionMutation, createBrowserOsMcpToggleMutation, createLaunchPickerMutation, hostEngines } from "#lib/api/hosts.ts";
  import type { HostDetail, HostDetailResponse } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { runQuiet } from "./actions";
  import HostChoice from "./HostChoice.svelte";
  import HostInstructions from "./HostInstructions.svelte";
  import HostOutputFilter from "./HostOutputFilter.svelte";
  import HostRemoteStarts from "./HostRemoteStarts.svelte";
  import HostToggle from "./HostToggle.svelte";

  let { host, id, overview }: { host: HostDetail; id: string; overview?: HostDetailResponse["overview"] } = $props();

  const qc = useQueryClient();
  const picker = createLaunchPickerMutation(qc);
  const browserOs = createBrowserOsMcpToggleMutation(qc);
  const agentsVersion = createAgentsVersionMutation(qc);
  const canManage = $derived($authStore.can("hosts.manage"));
</script>

<SettingsGroup id="host-agents" title="How agents work here">
  {#if !canManage}<div class="px-4 py-3"><ReadOnly needs="hosts.manage" /></div>{/if}
  <HostRemoteStarts {id} />
  <HostInstructions {id} fqdn={host.fqdn} />
  <!-- The per-host pin of the agent rules has no editor any more (D-6). One stored earlier still applies, so it stays visible until it is cleared. -->
  {#if host.agents_document_id_override != null}
    <SettingsRow testId="kept-agents-pin" label="Agent rules" description="Document {host.agents_document_id_override} pinned for this host earlier">
      {#snippet control()}<Button variant="outline" size="sm" aria-label="Clear the agent rules pin" disabled={!canManage || agentsVersion.isPending} onclick={() => void runQuiet(agentsVersion.mutateAsync({ id, document_id: null })).catch(() => {})}>Clear</Button>{/snippet}
    </SettingsRow>
  {/if}
  <HostChoice label="Model picker at the start" description="A bare start in a terminal asks first." value={host.launch_picker_override} fleet={overview?.launch_picker_enabled} disabled={!canManage} save={(value) => picker.mutateAsync({ id, value })}>
    {#snippet info()}<p>Needs cxx 1.1.1; applies after the next sync.</p>{/snippet}
  </HostChoice>
  <HostToggle label="BrowserOS MCP" description="Agents here can use the BrowserOS browser." checked={host.browseros_mcp_enabled} disabled={!canManage} save={(value) => browserOs.mutateAsync({ id, value })} />
  <HostOutputFilter {id} engines={hostEngines(host)} />
</SettingsGroup>
