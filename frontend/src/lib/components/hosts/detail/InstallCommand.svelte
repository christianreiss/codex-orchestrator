<script lang="ts">
  /**
   * The install command of a host that exists: a fresh one-time command with the install landing live
   * below it (HOSTS-22, D-22), the same surface as Add host. It has no button of its own; the page and
   * the list open it with `mint()`, and `renew()` gives the host a new key first (D-3).
   *
   * A new command keeps the host's address binding. A host that moved would install and then be
   * refused, so while other addresses are refused the dialog says so and offers the two remedies.
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { createMintInstallerMutation, createReleaseIpBindingMutation, createRoamingToggleMutation, hostEngines } from "#lib/api/hosts.ts";
  import { ApiError } from "#lib/api/client.ts";
  import type { HostDetail, HostListItem, InstallerInfo } from "#lib/api/types.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import HostInstallProgress from "../HostInstallProgress.svelte";
  import { run } from "./actions";
  import RenewHostKey from "./RenewHostKey.svelte";

  type Props = { id: string; fqdn: string; curlInsecure?: boolean; host?: HostDetail | HostListItem };
  let { id, fqdn, curlInsecure, host }: Props = $props();

  const qc = useQueryClient();
  const mutation = createMintInstallerMutation(qc);
  const roaming = createRoamingToggleMutation(qc);
  const release = createReleaseIpBindingMutation(qc);
  let open = $state(false);
  let releaseOpen = $state(false);
  let result = $state<InstallerInfo | null>(null);
  let key = $state<RenewHostKey>();

  const canManage = $derived($authStore.can("hosts.manage"));
  const addresses = $derived([host?.ip4, host?.ip6].filter((ip): ip is string => !!ip));
  // Same rule as the server: a bound host accepts another address only while roaming, or while the
  // access of an untrusted host is open.
  const refusesOthers = $derived.by(() => {
    if (!host || !addresses.length || host.allow_roaming_ips) return false;
    if (host.secure) return true;
    const until = host.insecure_enabled_until ? Date.parse(host.insecure_enabled_until) : NaN;
    return !(until > Date.now());
  });

  async function doRelease(): Promise<void> {
    await run("IP binding released", release.mutateAsync({ id }), { rethrow: true });
    releaseOpen = false;
  }

  export async function mint(): Promise<void> {
    if (!canManage || mutation.isPending) return;
    try {
      const response = await mutation.mutateAsync({ id, curl_insecure: curlInsecure });
      await show(response.installer);
    } catch (err) {
      // The stored key cannot be read: only a new key gives a new command (D-3).
      if (err instanceof ApiError && err.code === "host_api_key_unavailable") {
        toast.error("This host's key cannot be read, so no install command can be made", {
          description: "A new key gives a new install command.",
          action: { label: "Renew key…", onClick: renew },
        });
        return;
      }
      toast.error(err instanceof Error ? err.message : "Could not create the install command");
    }
  }
  export function renew(): void { key?.ask(); }

  async function show(installer: InstallerInfo): Promise<void> {
    result = installer;
    open = true;
    await autoCopyText(installer.command, "Install command copied", "Install command ready");
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>Install command</Dialog.Title>
      <Dialog.Description>Run it on {fqdn}. Creating it replaces any earlier install command for this host.</Dialog.Description>
    </Dialog.Header>
    {#if result}
      <!-- A new command remounts it, so the steps start over. -->
      {#key result.command}
        <HostInstallProgress hostId={Number(id)} {fqdn} installer={result} engines={host ? hostEngines(host) : []} />
      {/key}
    {/if}
    {#if refusesOthers}
      <section class="flex flex-wrap items-center gap-x-4 gap-y-2 border-t pt-4" aria-labelledby="host-installer-binding">
        <div class="min-w-0 flex-1 basis-64">
          <h3 id="host-installer-binding" class="text-body font-medium">Has the host moved?</h3>
          <p class="text-body-sm text-muted-foreground">Its key works only from <span class="break-all font-mono">{addresses.join(", ")}</span>.</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={!canManage} onclick={() => (releaseOpen = true)}>Release IP binding</Button>
          <Button variant="outline" size="sm" disabled={!canManage || roaming.isPending} onclick={() => void run("IP changes allowed", roaming.mutateAsync({ id, value: true }))}>Allow IP changes</Button>
        </div>
      </section>
    {/if}
    <Dialog.Footer>
      <Button variant="outline" onclick={mint} disabled={mutation.isPending}>{mutation.isPending ? "Working…" : "Create a new one"}</Button>
      <Button onclick={() => (open = false)}>Done</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={releaseOpen}
  title="Release the IP binding?"
  description="The server forgets the address of {fqdn}. Its next valid request sets the new one; nothing else changes."
  confirmLabel="Release binding"
  busy={release.isPending}
  onConfirm={doRelease}
/>

<RenewHostKey bind:this={key} {id} {fqdn} trusted={host?.secure ?? true} onRenewed={(installer) => void show(installer)} />
