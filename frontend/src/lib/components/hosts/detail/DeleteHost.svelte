<script lang="ts">
  /** Deletes the host after its exact name was typed. The page opens it with `ask()`. */
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { createDeleteHostMutation } from "#lib/api/hosts.ts";

  let { id, fqdn }: { id: string; fqdn: string } = $props();

  const mutation = createDeleteHostMutation(useQueryClient());
  let open = $state(false);
  let error = $state<string | null>(null);

  export function ask(): void { error = null; open = true; }
  async function remove(): Promise<void> {
    error = null;
    try {
      await mutation.mutateAsync({ id });
      open = false;
      toast.success(`Host ${fqdn} deleted`);
      void goto(resolve("hosts"));
    } catch (err) {
      // Shown in the dialog beside the action, not only as a toast; the page stays on the host.
      error = `Could not delete ${fqdn}: ${(err instanceof Error && err.message) || "the server returned no reason"}.`;
    }
  }
</script>

<ConfirmDialog
  bind:open
  title="Delete host?"
  description={`${fqdn} loses access, its queued agent work ends and its settings here are deleted. To bring it back, add it again and run the new install command.`}
  confirmLabel="Delete host"
  busyLabel="Deleting…"
  destructive
  busy={mutation.isPending}
  requireText={fqdn}
  requireTextLabel="Type the FQDN to confirm"
  {error}
  onConfirm={remove}
/>
