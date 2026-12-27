<script lang="ts">
  /**
   * Renew key (D-3): the one way to give an existing host a new key, also when the stored key cannot be
   * read (`host_api_key_unavailable`). It asks for the exact name, because the installed host stops
   * working until the new install command ran there. The page opens it with `ask()`.
   */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { createRotateHostKeyMutation } from "#lib/api/hosts.ts";
  import type { InstallerInfo } from "#lib/api/types.ts";

  type Props = { id: string; fqdn: string; trusted: boolean; onRenewed: (installer: InstallerInfo) => void };
  let { id, fqdn, trusted, onRenewed }: Props = $props();

  const mutation = createRotateHostKeyMutation(useQueryClient());
  let open = $state(false);
  let error = $state<string | null>(null);

  export function ask(): void { error = null; open = true; }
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
/>
