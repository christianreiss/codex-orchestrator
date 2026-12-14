<script lang="ts">
  /** Access: is this host trusted, and is temporary access open. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Section } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { createSecureToggleMutation, isInsecureWindowActive } from "#lib/api/hosts.ts";
  import { createEnableInsecureMutation, createDisableInsecureMutation, insecureSummaryQuery } from "#lib/api/insecure.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import ReadOnlyNote from "./ReadOnlyNote.svelte";
  import type { HostDetail } from "#lib/api/types.ts";
  import InsecureCountdown from "../InsecureCountdown.svelte";
  import InsecureWindowPopover from "../InsecureWindowPopover.svelte";
  import ToggleRow from "../ToggleRow.svelte";
  import { run, runQuiet } from "./actions";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate } from "#lib/components/ui/confirm-gate.svelte.ts";

  type Props = { host: HostDetail; id: string };
  let { host, id }: Props = $props();

  const qc = useQueryClient();
  const secure = createSecureToggleMutation(qc);
  const enable = createEnableInsecureMutation(qc);
  const disable = createDisableInsecureMutation(qc);
  const windowOpen = $derived(isInsecureWindowActive(host));
  const canTrust = $derived($authStore.can("hosts.security_transition"));
  const canOpen = $derived($authStore.can("hosts.activate_insecure"));
  // While the fleet window is open the server refuses to close one host ("close it first"), so the page says so instead.
  const fleetWindow = insecureSummaryQuery();
  const fleetUntil = $derived(fleetWindow.data?.fleet_window?.open ? fleetWindow.data.fleet_window.until : null);
  // Trusting a host widens what it may fetch, so it asks once (D-2); taking trust away is one click.
  const trustGate = new ConfirmGate<true>();
  function setTrusted(value: boolean): Promise<void> {
    return value ? trustGate.ask(true) : runQuiet(secure.mutateAsync({ id, value: false }));
  }
  function reviewAccess(): void {
    window.dispatchEvent(new CustomEvent("codex:open-insecure-approvals"));
  }
</script>

<Section id="host-access" title="Access">
  {#if !canTrust && !canOpen}<ReadOnlyNote capability="hosts.security_transition" />{/if}
  <ToggleRow
    label="Trusted host"
    note="Secure: may fetch credentials at any time. An untrusted host can only do so while its access is open."
    checked={host.secure}
    disabled={!canTrust}
    controlled
    onchange={setTrusted}
  />
  {#if canTrust && !canOpen}<ReadOnlyNote capability="hosts.activate_insecure" />{/if}
  {#if windowOpen || host.secure === false}
    <div class="flex flex-wrap items-center justify-between gap-2 py-2.5">
      <div class="min-w-0">
        <span class="block text-body">Access</span>
        <span class="block text-body-sm text-muted-foreground">{windowOpen ? "Open, closes by itself" : "Closed until a request is allowed or you open it"}</span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        {#if windowOpen}
          <InsecureCountdown until={host.insecure_enabled_until} />
          <InsecureWindowPopover
            label="Extend"
            variant="outline"
            heading="Extend open access"
            confirmLabel="Extend"
            disabled={!canOpen}
            initial={host.insecure_window_minutes ?? 10}
            from={host.insecure_enabled_until}
            endLabel="Extend to"
            onConfirm={(duration_minutes) => run("Access extended", enable.mutateAsync({ id, duration_minutes }))}
          />
          {#if fleetUntil}
            <span class="text-body-sm text-muted-foreground" data-testid="fleet-window-note">Open for all hosts until {formatDateTime(fleetUntil)}</span>
            <Button variant="ghost" onclick={reviewAccess}>Review access</Button>
          {:else}
            <Button variant="ghost" disabled={!canOpen || disable.isPending} onclick={() => run("Access closed", disable.mutateAsync({ id }))}>{disable.isPending ? "Closing…" : "Close now"}</Button>
          {/if}
        {:else}
          <InsecureWindowPopover
            label="Open access"
            heading="Open access"
            confirmLabel="Open"
            disabled={!canOpen}
            initial={host.insecure_window_minutes ?? 10}
            onConfirm={(duration_minutes) => run("Access opened", enable.mutateAsync({ id, duration_minutes }))}
          />
        {/if}
      </div>
    </div>
  {/if}
</Section>

<ConfirmDialog
  bind:open={trustGate.open}
  title={`Trust ${host.fqdn}?`}
  description="A trusted host may fetch the fleet's credentials at any time, without an open access window, and keeps them on disk between runs. Taking trust away again is one click."
  confirmLabel="Trust host"
  busyLabel="Saving…"
  busy={trustGate.busy}
  error={trustGate.error}
  onConfirm={() => trustGate.confirm(() => secure.mutateAsync({ id, value: true }), "Could not trust the host")}
  onClose={() => trustGate.cancel()}
/>
