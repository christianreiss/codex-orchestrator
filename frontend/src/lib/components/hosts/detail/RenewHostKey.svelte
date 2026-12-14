<script lang="ts">
  /**
   * Renew key (D-3): the one place that gives an existing host a new key. Adding
   * a known name on the Hosts page is refused, so this is also the way out when
   * the stored key cannot be read (`host_api_key_unavailable`). Asks for the
   * exact name, like Delete host, because the installed host stops working.
   */
  import KeyRound from "@lucide/svelte/icons/key-round";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { Section } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { createRotateHostKeyMutation } from "#lib/api/hosts.ts";
  import type { InstallerInfo } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import ReadOnlyNote from "./ReadOnlyNote.svelte";

  type Props = { id: string; fqdn: string; trusted: boolean; onRenewed: (installer: InstallerInfo) => void };
  let { id, fqdn, trusted, onRenewed }: Props = $props();

  const mutation = createRotateHostKeyMutation(useQueryClient());
  const canRenew = $derived($authStore.can("hosts.security_transition"));
  let open = $state(false);
  let error = $state<string | null>(null);

  async function renew(): Promise<void> {
    error = null;
    try {
      const response = await mutation.mutateAsync({ id, fqdn });
      open = false;
      toast.success(`New key for ${fqdn}; run the install command on it`);
      onRenewed(response.installer);
    } catch (err) {
      error = `Could not renew the key of ${fqdn}: ${(err instanceof Error && err.message) || "the server returned no reason"}.`;
    }
  }
</script>

<Section id="renew-key" title="Renew key" description="Gives this host a new key and a new install command. Use it when the key may have leaked or cannot be read any more." danger>
  {#if !canRenew}<ReadOnlyNote capability="hosts.security_transition" />{/if}
  <Button id="renew-host-key" variant="outline" disabled={!canRenew} onclick={() => { error = null; open = true; }}><KeyRound class="h-4 w-4" /> Renew key…</Button>
</Section>

<ConfirmDialog
  bind:open
  title="Renew the key of this host?"
  description={`The current key stops working at once: ${fqdn} can no longer sync, its queued agent work is cancelled and its agent connections end until the new install command runs on it. Trust, engines and every other setting stay.${trusted ? "" : " Because the host is not trusted, its access opens for 30 minutes so the installer can fetch credentials."}`}
  confirmLabel="Renew key"
  busyLabel="Renewing…"
  destructive
  busy={mutation.isPending}
  requireText={fqdn}
  requireTextLabel="Type the FQDN to confirm"
  {error}
  onConfirm={renew}
>
  <div class="rounded-md border border-destructive/40 px-3 py-2">
    <p class="text-caption text-muted-foreground">Host</p>
    <p class="break-all font-mono text-body font-semibold">{fqdn}</p>
  </div>
</ConfirmDialog>
