<script lang="ts">
  /** From where this host may connect, and how strictly the server looks at it. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { ReadOnly, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { createCurlInsecureToggleMutation, createReleaseIpBindingMutation, createReverseDnsMutation, createRoamingToggleMutation } from "#lib/api/hosts.ts";
  import type { HostDetail, HostDetailResponse } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { run } from "./actions";
  import HostChoice from "./HostChoice.svelte";
  import HostConnection from "./HostConnection.svelte";
  import HostToggle from "./HostToggle.svelte";

  let { host, id, overview }: { host: HostDetail; id: string; overview?: HostDetailResponse["overview"] } = $props();

  const qc = useQueryClient();
  const canManage = $derived($authStore.can("hosts.manage"));
  const roaming = createRoamingToggleMutation(qc);
  const curlInsecure = createCurlInsecureToggleMutation(qc);
  const reverseDns = createReverseDnsMutation(qc);
  const release = createReleaseIpBindingMutation(qc);
  let releaseOpen = $state(false);

  const reverse = $derived.by<boolean | null>(() => {
    const raw = (host.reverse_dns_mode ?? "").toString().toLowerCase();
    return ["enabled", "1", "true"].includes(raw) ? true : ["disabled", "0", "false"].includes(raw) ? false : null;
  });
  const bound = $derived(!!(host.ip4 || host.ip6));
  async function doRelease(): Promise<void> {
    await run("IP binding released", release.mutateAsync({ id }), { rethrow: true });
    releaseOpen = false;
  }
</script>

<SettingsGroup id="host-network" title="Network">
  {#if !canManage}<div class="px-4 py-3"><ReadOnly needs="hosts.manage" /></div>{/if}
  <HostConnection {id} hostVersion={host.wrapper_version} />
  <HostToggle label="Allow IP changes" description="The host may connect from a new address at any time." checked={host.allow_roaming_ips} disabled={!canManage} save={(value) => roaming.mutateAsync({ id, value })} />
  {#if bound}
    <SettingsRow label="IP binding" description={host.allow_roaming_ips ? "Its last address, kept for reference." : "The host's key only works from its known address."}>
      {#snippet control()}<Button variant="outline" size="sm" disabled={!canManage} onclick={() => (releaseOpen = true)}>Release IP binding</Button>{/snippet}
    </SettingsRow>
  {/if}
  <HostChoice label="DNS name check" description="Refuses this host when its address and DNS name do not match." value={reverse} fleet={overview?.reverse_dns_enabled} disabled={!canManage} save={(value) => reverseDns.mutateAsync({ id, mode: value === null ? "global" : value ? "enabled" : "disabled" })} />
  <HostToggle label="Skip TLS check" description="Sync without checking the server's certificate." checked={host.curl_insecure} disabled={!canManage} save={(value) => curlInsecure.mutateAsync({ id, value })} />
</SettingsGroup>

<ConfirmDialog
  bind:open={releaseOpen}
  title="Release the IP binding?"
  description="The server forgets the address of {host.fqdn}. Its next valid request sets the new one; nothing else changes."
  confirmLabel="Release binding"
  busy={release.isPending}
  onConfirm={doRelease}
/>
