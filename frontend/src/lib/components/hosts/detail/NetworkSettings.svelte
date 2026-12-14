<script lang="ts">
  /** Network: IP binding, TLS and reverse DNS. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import {
    createCurlInsecureToggleMutation,
    createReleaseIpBindingMutation,
    createReverseDnsMutation,
    createRoamingToggleMutation,
  } from "#lib/api/hosts.ts";
  import type { HostDetail, HostDetailResponse } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import ReadOnlyNote from "./ReadOnlyNote.svelte";
  import ChoiceRow from "./ChoiceRow.svelte";
  import ToggleRow from "../ToggleRow.svelte";
  import { run, runQuiet } from "./actions";

  type Props = { host: HostDetail; id: string; overview?: HostDetailResponse["overview"] };
  let { host, id, overview }: Props = $props();
  const canManage = $derived($authStore.can("hosts.manage"));

  const qc = useQueryClient();
  const roaming = createRoamingToggleMutation(qc);
  const curlInsecure = createCurlInsecureToggleMutation(qc);
  const reverseDns = createReverseDnsMutation(qc);
  const release = createReleaseIpBindingMutation(qc);
  let releaseOpen = $state(false);

  type Mode = "global" | "enabled" | "disabled";
  // The fleet option names what the fleet currently does, so the choice states its effect.
  const MODES: Array<{ id: Mode; label: string }> = $derived([
    { id: "global", label: overview ? `Fleet default (${overview.reverse_dns_enabled ? "on" : "off"})` : "Fleet default" },
    { id: "enabled", label: "Always" },
    { id: "disabled", label: "Never" },
  ]);
  const mode = $derived.by<Mode>(() => {
    const raw = (host.reverse_dns_mode ?? "").toString().toLowerCase();
    if (raw === "enabled" || raw === "1" || raw === "true") return "enabled";
    if (raw === "disabled" || raw === "0" || raw === "false") return "disabled";
    return "global";
  });

  async function setMode(next: Mode): Promise<void> {
    await runQuiet(reverseDns.mutateAsync({ id, mode: next }));
  }
  async function doRelease(): Promise<void> {
    await run("IP binding released", release.mutateAsync({ id }), { rethrow: true });
    releaseOpen = false;
  }
</script>

<div>
  {#if !canManage}<ReadOnlyNote capability="hosts.manage" />{/if}
  <dl class="mb-2 flex flex-wrap gap-x-6 gap-y-1 text-body-sm text-muted-foreground">
    <div><dt class="mr-1.5 inline">IPv4</dt><dd class="inline font-mono">{host.ip4 ?? "none"}</dd></div>
    <div><dt class="mr-1.5 inline">IPv6</dt><dd class="inline font-mono">{host.ip6 ?? "none"}</dd></div>
  </dl>
  <ToggleRow
    label="Allow IP changes"
    note="Roaming: the host may connect from a new IP address without its binding being released first."
    checked={host.allow_roaming_ips}
    disabled={!canManage}
    onchange={(v) => runQuiet(roaming.mutateAsync({ id, value: v }))}
  />
  <ToggleRow
    label="Skip TLS check"
    note="Curl insecure: the host config skips TLS verification when syncing, and the install command uses curl -k."
    checked={host.curl_insecure}
    disabled={!canManage}
    onchange={(v) => runQuiet(curlInsecure.mutateAsync({ id, value: v }))}
  />
  <ChoiceRow
    label="Reverse DNS lookup"
    note="Require the connecting IP to match the host's DNS records (forward and PTR)."
    value={mode}
    options={MODES}
    disabled={!canManage || reverseDns.isPending}
    onselect={setMode}
  />
  {#if host.ip4 || host.ip6}
    <div class="flex flex-wrap items-center justify-between gap-2 py-2.5">
      <span>
        <span class="block text-body">Release IP binding</span>
        <span class="block text-body-sm text-muted-foreground">Forget the stored addresses; the next valid request binds the new ones.</span>
      </span>
      <Button variant="outline" size="sm" disabled={!canManage} onclick={() => (releaseOpen = true)}>Release IP binding</Button>
    </div>
  {/if}
</div>

<ConfirmDialog
  bind:open={releaseOpen}
  title="Release IP binding?"
  description="Clear the stored IPv4 and IPv6 bindings for this host. Its next valid authenticated request will establish the new binding; security and roaming settings stay unchanged."
  confirmLabel="Release binding"
  destructive
  busy={release.isPending}
  onConfirm={doRelease}
/>
