<script lang="ts">
  /** Advanced: priority, usage limits, update behaviour and integrations. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { wrapperCanaryMutation } from "#lib/api/wrapper-rollout.ts";
  import { hostSpawnQuery } from "#lib/api/settings.ts";
  import {
    createAutoUpdateToggleMutation,
    createBrowserOsMcpToggleMutation,
    createVipToggleMutation,
  } from "#lib/api/hosts.ts";
  import type { HostDetail } from "#lib/api/types.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import ToggleRow from "../ToggleRow.svelte";
  import { runQuiet } from "./actions";
  import { VIP_LABEL, VIP_NOTE, VIP_SPAWN_NOTE } from "../vip";

  type Props = { host: HostDetail; id: string };
  let { host, id }: Props = $props();

  const qc = useQueryClient();
  const vip = createVipToggleMutation(qc);
  const autoUpdate = createAutoUpdateToggleMutation(qc);
  const canary = wrapperCanaryMutation();
  const browserOs = createBrowserOsMcpToggleMutation(qc);
  const spawn = hostSpawnQuery();
  // Turning VIP on can make the host a System Spawn source: the server asks for
  // the capability that registers hosts. Turning it off stays `hosts.manage`.
  const canGrantVip = $derived($authStore.can("hosts.security_transition"));

  /** The pending "turn VIP on" request; settles the switch's own promise. */
  let grant = $state<{ resolve: () => void; reject: (err: unknown) => void } | null>(null);
  let grantOpen = $state(false);
  let grantError = $state<string | null>(null);

  function changeVip(value: boolean): Promise<void> {
    if (!value) return runQuiet(vip.mutateAsync({ id, value }));
    grantError = null;
    grantOpen = true;
    return new Promise((resolve, reject) => (grant = { resolve, reject }));
  }
  async function confirmVip(): Promise<void> {
    grantError = null;
    try {
      await vip.mutateAsync({ id, value: true });
      grant?.resolve();
      grant = null;
      grantOpen = false;
    } catch (err) {
      grantError = `Could not make ${host.fqdn} a priority host: ${(err instanceof Error && err.message) || "the server returned no reason"}`;
    }
  }
  function cancelVip(): void {
    grant?.reject(new Error("cancelled"));
    grant = null;
  }
</script>

<div>
  <h3 class="mb-1 text-h2">Fleet behaviour and integrations</h3>
  <ToggleRow
    label={VIP_LABEL}
    note={[VIP_NOTE, spawn.data?.enabled ? VIP_SPAWN_NOTE : null, !host.vip && !canGrantVip ? missingCapabilityReason("hosts.security_transition") : null].filter(Boolean).join(" ")}
    checked={host.vip}
    disabled={!host.vip && !canGrantVip}
    controlled
    onchange={changeVip}
  />
  {#if spawn.data?.enabled}
    <a href={resolve("settings?group=hosts#host-spawn")} class="text-body-sm text-primary underline-offset-2 hover:underline">System Spawn setting</a>
  {/if}
  <ToggleRow label="Update automatically" note="Auto-update: the host agent and engine CLIs follow the fleet target versions." checked={host.effective_auto_update_enabled} onchange={(v) => runQuiet(autoUpdate.mutateAsync({ id, value: v }))} />
  <ToggleRow label="Try new host-agent versions early" note="cxx rollout canary: receives each staged rollout before every wave." checked={host.wrapper_canary ?? false} onchange={(v) => runQuiet(canary.mutateAsync({ hostId: Number(id), enabled: v }))} />
  <ToggleRow label="BrowserOS MCP" note="Adds the BrowserOS MCP server to each engine assigned to this host." checked={host.browseros_mcp_enabled} onchange={(v) => runQuiet(browserOs.mutateAsync({ id, value: v }))} />
</div>

<ConfirmDialog
  bind:open={grantOpen}
  title={`Make ${host.fqdn} a priority host?`}
  description={`Usage limits only warn on ${host.fqdn} instead of blocking it. ${spawn.data?.enabled ? "System Spawn is on, so agents on this host may also register new hosts and hand out their install commands." : "If System Spawn is turned on later, agents on this host may also register new hosts."}`}
  confirmLabel="Make priority host"
  busyLabel="Saving…"
  busy={vip.isPending}
  error={grantError}
  onConfirm={confirmVip}
  onClose={cancelVip}
/>
