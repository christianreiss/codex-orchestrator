<script lang="ts">
  import SettingRow from "./SettingRow.svelte";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { apiStateMutation, apiStateQuery } from "#lib/api/settings.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";

  type Props = { bordered?: boolean };
  let { bordered = true }: Props = $props();

  const query = apiStateQuery();
  const mutation = apiStateMutation();
  const data = $derived(query.data);
  const canManage = $derived($authStore.can("settings.manage"));
  /** "API traffic: On/Off" (D-2): the switch shows traffic, not the kill flag. */
  const on = $derived(!(data?.disabled ?? false));
  // Turning traffic off stops everything, this console included, so it asks once; turning it on is one click.
  const gate = new ConfirmGate<true>();

  const description = $derived.by(() => {
    if (query.isPending) return "Loading current state…";
    if (query.isError) return `Failed to load: ${query.error?.message ?? "unknown"}`;
    const state = on
      ? "Hosts, gateways, MCP and this console are answered."
      : "Off: every route answers 503, this console and sign-in included. This switch still works on a page that stayed open.";
    return canManage ? state : `${state} ${missingCapabilityReason("settings.manage")}`;
  });

  function set(value: boolean): Promise<unknown> {
    return value ? mutation.mutateAsync(false) : gate.ask(true);
  }
</script>

<SettingRow
  id="api-state"
  {bordered}
  label={query.isSuccess ? `API traffic: ${on ? "On" : "Off"}` : "API traffic"}
  {description}
  checked={on}
  controlled
  disabled={query.isPending || query.isError || !canManage}
  onCheckedChange={set}
  info={query.isSuccess && !on ? recovery : undefined}
/>

{#snippet recovery()}
  <!-- Sign-in answers 503 too: without an open page, the server is the way back. -->
  <p class="text-xs text-muted-foreground">No page left open? Run <code class="font-mono">bin/install.sh api-traffic on</code> on the server.</p>
{/snippet}

<ConfirmDialog
  bind:open={gate.open}
  title="Turn off all API traffic?"
  description="Every route answers 503 at once: hosts can no longer sync or fetch credentials, the gateways, MCP and installers stop, and running agent work that needs this server fails. This console and sign-in stop too."
  confirmLabel="Turn off API traffic"
  busyLabel="Turning off…"
  destructive
  busy={gate.busy}
  error={gate.error}
  onConfirm={() => gate.confirm(() => mutation.mutateAsync(true), "Could not turn off API traffic")}
  onClose={() => gate.cancel()}
>
  <p class="text-body-sm">Stay on this page: the switch keeps working here, so you can turn traffic back on. Opening another page, reloading or signing in again gets an error until traffic is on.</p>
</ConfirmDialog>
