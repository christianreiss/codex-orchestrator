<script lang="ts">
  import { formatDateTime } from "#lib/utils/format.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  /**
   * The header's install command (mint installer). Primary, "Get install command", only while the
   * host is not installed yet, the one state in which it is the next step; for a host that was
   * seen it is an outline "Reinstall…", since nothing needs doing (C1, NAV-3, HOSTS-21).
   * Exposes `mint()` so the Needs-attention list can trigger it.
   *
   * A reinstall does not change the host's IP binding, so the dialog shows it and
   * offers its two remedies (roaming, release) next to the command: a host that
   * moved would otherwise install and then be refused.
   */
  import Download from "@lucide/svelte/icons/download";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import {
    createMintInstallerMutation,
    createReleaseIpBindingMutation,
    createRoamingToggleMutation,
    hostStatusKind,
  } from "#lib/api/hosts.ts";
  import { autoCopyText } from "#lib/utils/clipboard.ts";
  import type { HostDetail, HostListItem, InstallerInfo } from "#lib/api/types.ts";
  import ToggleRow from "../ToggleRow.svelte";
  import { run, runQuiet } from "./actions";

  type Props = {
    id: string;
    fqdn: string;
    curlInsecure?: boolean;
    host?: HostDetail | HostListItem;
    /** Dialog only, no header button: the Hosts list opens it from a row's "Install command". */
    hideTrigger?: boolean;
  };
  let { id, fqdn, curlInsecure, host, hideTrigger = false }: Props = $props();

  const qc = useQueryClient();
  const mutation = createMintInstallerMutation(qc);
  const roaming = createRoamingToggleMutation(qc);
  const release = createReleaseIpBindingMutation(qc);
  let open = $state(false);
  let releaseOpen = $state(false);
  let result = $state<InstallerInfo | null>(null);

  const notInstalled = $derived(!host || hostStatusKind(host) === "not-installed");
  const bound = $derived(Boolean(host?.ip4 || host?.ip6));
  // Same rule as the server: a bound host accepts another address only while
  // roaming, or while an insecure host's approval window is open.
  const refusesOthers = $derived.by(() => {
    if (!host || !bound || host.allow_roaming_ips) return false;
    if (host.secure) return true;
    const until = host.insecure_enabled_until ? Date.parse(host.insecure_enabled_until) : NaN;
    return !(until > Date.now());
  });

  async function doRelease(): Promise<void> {
    await run("IP binding released", release.mutateAsync({ id }), { rethrow: true });
    releaseOpen = false;
  }

  export async function mint(): Promise<void> {
    try {
      const response = await mutation.mutateAsync({ id, curl_insecure: curlInsecure });
      result = response.installer;
      open = true;
      await autoCopyText(response.installer.command, "Install command copied", "Install command ready");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create the install command");
    }
  }
</script>

{#if !hideTrigger}
  <Button variant={notInstalled ? "default" : "outline"} onclick={mint} disabled={mutation.isPending}
    title={notInstalled ? "Mint installer: a one-time command that installs the host agent" : "Mint installer: a one-time command that reinstalls or updates the host agent; it replaces any earlier command"}>
    <Download class="h-4 w-4" /> {mutation.isPending ? "Working…" : notInstalled ? "Get install command" : "Reinstall…"}
  </Button>
{/if}

<Dialog.Root bind:open>
  <Dialog.Content size="lg">
    <Dialog.Header>
      <Dialog.Title>Install command</Dialog.Title>
      <Dialog.Description>
        {result?.label ?? "Installer"} for {fqdn}. Run it on the host. It works once and expires {result ? formatDateTime(result.expires_at) : "soon"}.
      </Dialog.Description>
    </Dialog.Header>
    <div class="space-y-3">
      <div class="space-y-1.5">
        <Label for="host-installer-url">Installer URL</Label>
        <Input id="host-installer-url" readonly value={result?.url ?? ""} class="font-mono" />
      </div>
      <div class="space-y-1.5">
        <Label for="host-installer-command">Command</Label>
        <Textarea id="host-installer-command" readonly class="h-36 min-h-0 resize-none bg-muted/40 p-3 font-mono text-body-sm" value={result?.command ?? ""} />
      </div>
      {#if host && bound}
        <section class="space-y-2" aria-labelledby="host-installer-binding">
          <h3 id="host-installer-binding" class="text-body font-semibold">IP binding</h3>
          <dl class="flex flex-wrap gap-x-6 gap-y-1 text-body-sm text-muted-foreground">
            <div><dt class="mr-1.5 inline">IPv4</dt><dd class="inline font-mono">{host.ip4 ?? "none"}</dd></div>
            <div><dt class="mr-1.5 inline">IPv6</dt><dd class="inline font-mono">{host.ip6 ?? "none"}</dd></div>
          </dl>
          {#if refusesOthers}
            <Alert variant="warning">
              <AlertTitle>Other addresses are refused</AlertTitle>
              <AlertDescription>
                This host's key works only from the addresses above, and a new install command keeps them. If the host moved, release the binding before running the command. If its address changes by design (floating cluster address, NAT pool), allow IP changes.
              </AlertDescription>
            </Alert>
          {/if}
          <ToggleRow
            label="Allow IP changes"
            note="Roaming: the host may connect from a new IP address without its binding being released first."
            checked={host.allow_roaming_ips}
            onchange={(v) => runQuiet(roaming.mutateAsync({ id, value: v }))}
          />
          <div class="flex flex-wrap items-center justify-between gap-2 py-1">
            <span class="text-body-sm text-muted-foreground">Forget the stored addresses; the next valid request binds the new ones.</span>
            <Button variant="outline" size="sm" onclick={() => (releaseOpen = true)}>Release IP binding</Button>
          </div>
        </section>
      {/if}
    </div>
    <Dialog.Footer>
      <Button variant="secondary" onclick={mint} disabled={mutation.isPending}>
        <RefreshCw class="h-4 w-4" /> {mutation.isPending ? "Working…" : "Create a new one"}
      </Button>
      <CopyButton value={result?.url ?? ""} label="Copy URL" toastMessage="Installer URL copied" disabled={!result?.url} />
      <CopyButton value={result?.command ?? ""} label="Copy command" toastMessage="Install command copied" disabled={!result?.command} />
      <Button variant="ghost" onclick={() => (open = false)}>Close</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={releaseOpen}
  title="Release IP binding?"
  description="Clear the stored IPv4 and IPv6 bindings for {fqdn}. Its next valid authenticated request will establish the new binding; security and roaming settings stay unchanged."
  confirmLabel="Release binding"
  destructive
  busy={release.isPending}
  onConfirm={doRelease}
/>
