<script lang="ts">
  /** The switch for everything this server answers. Off stops this console too, so it asks once; on is one click. */
  import { rowReport, SettingsRow } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { apiStateMutation, apiStateQuery } from "#lib/api/settings.ts";
  import { authStore } from "#lib/stores/auth.ts";

  const query = apiStateQuery();
  const mutation = apiStateMutation();
  /** The switch shows traffic, not the kill flag. */
  const on = $derived(!(query.data?.disabled ?? false));
  const label = $derived(query.isSuccess ? `API traffic: ${on ? "On" : "Off"}` : "API traffic");
  const gate = new ConfirmGate<true>();
  const set = (next: boolean): Promise<unknown> => (next ? mutation.mutateAsync(false) : gate.ask(true)).catch(() => undefined);
</script>

<SettingsRow
  id="api-state" {label} labelFor="api-state-toggle"
  description={query.isSuccess && !on ? "Everything gets error 503, this console and sign-in too. This switch still works while the page stays open." : "Apps, hosts, agents and this console."}
  {...rowReport(mutation, query, gate.open)}
  note={query.isSuccess && !on ? recovery : undefined}
>
  {#snippet control()}<Switch id="api-state-toggle" bind:checked={() => on, (next) => void set(next)} disabled={!query.isSuccess || mutation.isPending || !$authStore.can("settings.manage")} />{/snippet}
</SettingsRow>

<!-- Sign-in answers 503 too: without an open page, the server is the way back. -->
{#snippet recovery()}<p class="mt-1 text-body-sm text-muted-foreground">No page left open? Run <code class="font-mono text-caption">bin/install.sh api-traffic on</code> on the server.</p>{/snippet}

<ConfirmDialog
  bind:open={gate.open}
  title="Turn off all API traffic?"
  description="Every request gets error 503 at once: apps, MCP and installers stop, hosts cannot sync or fetch credentials, and agent work that needs this server fails. This console and sign-in stop too."
  confirmLabel="Turn off API traffic"
  busyLabel="Turning off…"
  destructive
  busy={gate.busy}
  error={gate.error}
  onConfirm={() => gate.confirm(() => mutation.mutateAsync(true), "Could not turn off API traffic")}
  onClose={() => gate.cancel()}
>
  <p class="text-body-sm">Stay on this page: the switch keeps working here. Opening another page, reloading or signing in again gets an error until traffic is back on.</p>
</ConfirmDialog>
