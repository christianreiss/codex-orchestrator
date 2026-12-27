<script lang="ts">
  /** Who may fetch the fleet's credentials here: trust, the open access of a host without it, and its secrets. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { ReadOnly, SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate } from "#lib/components/ui/confirm-gate.svelte.ts";
  import { createSecureToggleMutation, isInsecureWindowActive } from "#lib/api/hosts.ts";
  import { createDisableInsecureMutation, createEnableInsecureMutation, insecureSummaryQuery } from "#lib/api/insecure.ts";
  import type { HostDetail } from "#lib/api/types.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import InsecureCountdown from "../InsecureCountdown.svelte";
  import InsecureWindowPopover from "../InsecureWindowPopover.svelte";
  import { run } from "./actions";
  import HostSecrets from "./HostSecrets.svelte";
  import HostToggle from "./HostToggle.svelte";

  let { host, id }: { host: HostDetail; id: string } = $props();

  const qc = useQueryClient();
  const secure = createSecureToggleMutation(qc);
  const enable = createEnableInsecureMutation(qc);
  const disable = createDisableInsecureMutation(qc);
  const windowOpen = $derived(isInsecureWindowActive(host));
  const canTrust = $derived($authStore.can("hosts.security_transition"));
  const canOpen = $derived($authStore.can("hosts.activate_insecure"));
  // While the fleet window is open the server refuses to close one host, so the row says so instead.
  const fleetWindow = insecureSummaryQuery();
  const fleetUntil = $derived(fleetWindow.data?.fleet_window?.open ? fleetWindow.data.fleet_window.until : null);
  // Trusting a host widens what it may fetch, so it asks once (D-2); taking trust away is one click.
  const trust = new ConfirmGate<true>();
  const setTrusted = (value: boolean) => (value ? trust.ask(true) : secure.mutateAsync({ id, value: false }));
  const minutes = $derived(host.insecure_window_minutes ?? 10);
  /** A failure is the popover's to show; only a success is said here. */
  const openFor = (said: string) => async (duration_minutes: number) => {
    await enable.mutateAsync({ id, duration_minutes });
    toast.success(said);
  };
</script>

<SettingsGroup id="host-access" title="Access">
  {#if !canTrust}<div class="px-4 py-3"><ReadOnly needs="hosts.security_transition" /></div>{/if}
  <HostToggle label="Trusted host" description="May fetch sign-ins at any time." checked={host.secure} disabled={!canTrust} save={setTrusted}>
    {#snippet info()}<p>A trusted host keeps the fleet's credentials on disk between runs. Every other host gets them only while its access is open, and clears them after a run.</p>{/snippet}
  </HostToggle>
  {#if !host.secure || windowOpen}
    <SettingsRow label="Access right now" testId="host-access-window">
      {#snippet note()}
        <p class="text-body-sm text-muted-foreground">
          {#if fleetUntil}<span data-testid="fleet-window-note">Open for all hosts until {formatDateTime(fleetUntil)}</span>
          {:else if windowOpen}<InsecureCountdown plain until={host.insecure_enabled_until} />, then it closes by itself
          {:else}Closed. Allow a request or open it here.{/if}
        </p>
        {#if canTrust && !canOpen}<ReadOnly needs="hosts.activate_insecure" />{/if}
      {/snippet}
      {#snippet control()}
        {#if windowOpen}
          <InsecureWindowPopover label="Extend" size="sm" variant="outline" heading="Extend open access" confirmLabel="Extend" disabled={!canOpen} initial={minutes} from={host.insecure_enabled_until} endLabel="Extend to"
            onConfirm={openFor("Access extended")} />
          {#if fleetUntil}<Button size="sm" variant="ghost" onclick={() => window.dispatchEvent(new CustomEvent("codex:open-insecure-approvals"))}>Host access</Button>
          {:else}<Button size="sm" variant="ghost" disabled={!canOpen || disable.isPending} onclick={() => run("Access closed", disable.mutateAsync({ id }))}>{disable.isPending ? "Closing…" : "Close now"}</Button>{/if}
        {:else}
          <InsecureWindowPopover label="Open access" size="sm" variant="outline" heading="Open access" confirmLabel="Open" disabled={!canOpen} initial={minutes}
            onConfirm={openFor("Access opened")} />
        {/if}
      {/snippet}
    </SettingsRow>
  {/if}
  <HostSecrets {id} />
</SettingsGroup>

<ConfirmDialog
  bind:open={trust.open}
  title="Trust {host.fqdn}?"
  description="It may fetch the fleet's credentials at any time and keeps them on disk between runs. You can take trust away again with one click."
  confirmLabel="Trust host"
  busyLabel="Saving…"
  busy={trust.busy}
  error={trust.error}
  onConfirm={() => trust.confirm(() => secure.mutateAsync({ id, value: true }), "Could not trust the host")}
  onClose={() => trust.cancel()}
/>
