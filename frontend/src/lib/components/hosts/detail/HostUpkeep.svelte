<script lang="ts">
  /** How this host keeps up with the fleet, and whether usage limits stop it. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { hostSpawnQuery } from "#lib/api/settings.ts";
  import { wrapperCanaryMutation } from "#lib/api/wrapper-rollout.ts";
  import { createAutoUpdateToggleMutation, createVipToggleMutation, hostEngines } from "#lib/api/hosts.ts";
  import type { HostDetail, HostDetailResponse } from "#lib/api/types.ts";
  import { ReadOnly, SettingsGroup } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { VIP_LABEL, VIP_NOTE, VIP_SPAWN_NOTE } from "../vip";
  import HostChoice from "./HostChoice.svelte";
  import HostCleanup from "./HostCleanup.svelte";
  import HostToggle from "./HostToggle.svelte";

  let { host, id, overview }: { host: HostDetail; id: string; overview?: HostDetailResponse["overview"] } = $props();

  const qc = useQueryClient();
  const autoUpdate = createAutoUpdateToggleMutation(qc);
  const vip = createVipToggleMutation(qc);
  const canary = wrapperCanaryMutation();
  const spawn = hostSpawnQuery();
  const canManage = $derived($authStore.can("hosts.manage"));
  // VIP can make the host a System Spawn source, so turning it on needs the capability that registers hosts.
  const canGrant = $derived($authStore.can("hosts.security_transition"));
  const grant = new ConfirmGate<true>();
</script>

<SettingsGroup id="host-upkeep" title="Updates and limits">
  {#if !canManage}<div class="px-4 py-3"><ReadOnly needs="hosts.manage" /></div>{/if}
  <HostChoice label="Automatic updates" description="The host agent and the CLIs follow the fleet's versions." value={host.auto_update_override} fleet={overview?.auto_update_enabled} disabled={!canManage} save={(value) => autoUpdate.mutateAsync({ id, value })} />
  <HostToggle label="Try new host-agent versions early" description="Gets each new cxx version before every other host." checked={host.wrapper_canary ?? false} disabled={!canManage} save={(enabled) => canary.mutateAsync({ hostId: Number(id), enabled })} />
  <HostToggle label={VIP_LABEL} description={VIP_NOTE} checked={host.vip} disabled={!canManage || (!host.vip && !canGrant)} save={(value) => (value ? grant.ask(true) : vip.mutateAsync({ id, value: false }))}>
    {#snippet note()}
      {#if spawn.data?.enabled}<p class="relative z-10 text-body-sm text-muted-foreground">{VIP_SPAWN_NOTE} <a class="link" href={resolve("settings?group=hosts#host-spawn")}>Fleet setting</a></p>{/if}
      {#if !host.vip && !canGrant}<p class="text-body-sm text-muted-foreground">{missingCapabilityReason("hosts.security_transition")}</p>{/if}
    {/snippet}
  </HostToggle>
  <HostCleanup {id} engines={hostEngines(host)} />
</SettingsGroup>

<ConfirmDialog
  bind:open={grant.open}
  title="Make {host.fqdn} a VIP host?"
  description="Usage limits only warn here instead of stopping work. {spawn.data?.enabled ? 'Its agents may also set up new hosts and hand out their install commands.' : 'If agents may set up new hosts one day, only those on VIP hosts can.'}"
  confirmLabel="Make VIP host"
  busyLabel="Saving…"
  busy={grant.busy}
  error={grant.error}
  onConfirm={() => grant.confirm(() => vip.mutateAsync({ id, value: true }), `Could not make ${host.fqdn} a VIP host`)}
  onClose={() => grant.cancel()}
/>
