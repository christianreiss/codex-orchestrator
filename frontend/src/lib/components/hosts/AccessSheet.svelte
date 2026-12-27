<script lang="ts">
  /** Host access: who asks, who is let in right now and until when, and the domains that never have to ask. */
  import { tick } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { createCloseFleetWindowMutation, createDisableAllInsecureMutation, createDisableInsecureMutation, createEnableInsecureMutation, createExtendAllInsecureMutation, createOpenFleetWindowMutation, createRevokeDomainMutation, insecureSummaryQuery } from "#lib/api/insecure.ts";
  import { HostName, Panel, ReadOnly, Section, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { ConfirmGate } from "#lib/components/ui/confirm-gate.svelte.ts";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import type { AccessDesk } from "./access-desk.svelte.ts";
  import AccessRequestList from "./AccessRequestList.svelte";
  import InsecureWindowPopover from "./InsecureWindowPopover.svelte";
  import NotifyButton from "./NotifyButton.svelte";

  type Props = {
    open: boolean;
    desk: AccessDesk;
    canDecide: boolean;
    /** Opened from the "open for all hosts" note: start at that row. */
    atFleet?: boolean;
    onOpenChange?: (open: boolean) => void;
  };
  let { open = $bindable(false), desk, canDecide, atFleet = false, onOpenChange }: Props = $props();

  const qc = useQueryClient();
  const summary = insecureSummaryQuery();
  const openFleet = createOpenFleetWindowMutation(qc);
  const closeFleet = createCloseFleetWindowMutation(qc);
  const extend = createEnableInsecureMutation(qc);
  const close = createDisableInsecureMutation(qc);
  const extendAll = createExtendAllInsecureMutation(qc);
  const closeAll = createDisableAllInsecureMutation(qc);
  const removeDomain = createRevokeDomainMutation(qc);

  // Nothing announces the moment an access ends, so the list follows the clock.
  const ahead = (at: string | null | undefined): boolean => !!at && Date.parse(at) > desk.now;
  // The fleet window is stored state, not a count of hosts: it can be open before any host used it.
  const fleetUntil = $derived(summary.data?.fleet_window?.open && ahead(summary.data.fleet_window.until) ? summary.data.fleet_window.until : null);
  const hosts = $derived((summary.data?.hosts ?? []).filter((host) => ahead(host.insecure_enabled_until)));
  const domains = $derived((summary.data?.domains ?? []).filter((domain) => domain.enabled_until === null || ahead(domain.enabled_until)));
  const anything = $derived(!!fleetUntil || hosts.length > 0 || domains.length > 0);

  const time = (at: string): string => (new Date(at).toDateString() === new Date(desk.now).toDateString() ? formatTime(at, { zone: false }) : formatDateTime(at));
  /** Minutes until 23:59 here, at least the server's 5. */
  function untilTonight(): number {
    const end = new Date();
    end.setHours(23, 59, 0, 0);
    return Math.max(5, Math.min(1440, Math.ceil((end.getTime() - Date.now()) / 60_000)));
  }
  const FLEET = [{ label: "1 hour", minutes: () => 60 }, { label: "4 hours", minutes: () => 240 }, { label: "8 hours", minutes: () => 480 }, { label: "Until tonight", minutes: untilTonight }];

  async function run(done: string, work: Promise<unknown>): Promise<void> {
    try { await work; toast.success(done); }
    catch (err) { toast.error(err instanceof Error ? err.message : "The server returned no reason"); }
  }
  // Letting every host in asks once (INT-4); a shorter time than now only takes access away.
  const fleetGate = new ConfirmGate<() => number>();
  const saveFleet = (minutes: () => number) => openFleet.mutateAsync({ duration_minutes: minutes() });
  const fleetEnd = $derived(fleetGate.value ? new Date(desk.now + fleetGate.value() * 60_000).toISOString() : null);
  function openForAll(minutes: () => number): void {
    if (fleetUntil && Date.now() + minutes() * 60_000 <= Date.parse(fleetUntil)) void run("Open for all hosts", saveFleet(minutes));
    else void fleetGate.ask(minutes).then(() => toast.success("Open for all hosts"), () => undefined);
  }
  /** Extending never shortens, so the server may have had nothing to do. */
  async function extendEvery(): Promise<void> {
    try {
      const { extended } = await extendAll.mutateAsync();
      if (extended > 0) toast.success(extended === 1 ? "Access of 1 host extended" : `Access of ${extended} hosts extended`);
      else toast.info("Every host is already open for longer");
    } catch (err) { toast.error(err instanceof Error ? err.message : "The server returned no reason"); }
  }
  /** The focus starts on the first answer, or on the sheet itself while nobody asks. */
  function focusDecision(event: Event): void {
    const allow = document.querySelector<HTMLElement>("[data-decision='allow']:not([disabled])");
    if (!allow) return;
    event.preventDefault();
    allow.focus();
  }
  $effect(() => { if (open && atFleet && summary.data) void tick().then(() => document.getElementById("fleet-window")?.scrollIntoView({ block: "center" })); });
</script>

<Sheet.Root bind:open onOpenChange={(value) => { open = value; onOpenChange?.(value); }}>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-lg" onOpenAutoFocus={focusDecision}>
    <Sheet.Header>
      <Sheet.Title>Host access</Sheet.Title>
      <Sheet.Description>Hosts that are not trusted get the fleet's sign-ins only while their access is open.</Sheet.Description>
    </Sheet.Header>
    <div class="space-y-7 pb-5">
      {#if !canDecide}<ReadOnly needs="hosts.activate_insecure" />{/if}
      <Section title="Requests">
        {#snippet actions()}{#if canDecide}<NotifyButton />{/if}{/snippet}
        <AccessRequestList {desk} {canDecide} />
      </Section>

      <Section title="Open now">
        {#snippet actions()}{#if hosts.length > 1}<Button size="sm" variant="ghost" disabled={!canDecide || extendAll.isPending} onclick={() => void extendEvery()}>Extend all</Button>{/if}{/snippet}
        {#if summary.isPending}<StateBlock state="loading" rows={2} />
        {:else if !summary.data}<StateBlock state="error" cause={summary.error} message="Could not load open access." onRetry={() => void summary.refetch()} />
        {:else}
          {#if summary.isError}<div class="mb-3"><StateBlock state="stale" cause={summary.error} message="Could not refresh open access" onRetry={() => void summary.refetch()} /></div>{/if}
          <Panel>
            <SettingsRow id="fleet-window" testId="fleet-window" label="All hosts" description={fleetUntil ? undefined : "Nobody has to ask for a while."}>
              {#snippet info()}
                <p>While this is open, the server does not check DNS names, and hosts may change their address and use Agent Messaging.</p>
                <p>Closing it also closes every host and domain below.</p>
              {/snippet}
              {#snippet note()}{#if fleetUntil}<p class="text-body-sm text-muted-foreground">Open until {time(fleetUntil)}</p>{/if}{/snippet}
              {#snippet control()}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger>
                    {#snippet child({ props })}<Button {...props} size="sm" variant="outline" disabled={!canDecide || openFleet.isPending}>{fleetUntil ? "Change" : "Open for all"}</Button>{/snippet}
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Content align="end" class="w-40">
                    {#each FLEET as choice (choice.label)}<DropdownMenu.Item onSelect={() => openForAll(choice.minutes)}>{choice.label}</DropdownMenu.Item>{/each}
                  </DropdownMenu.Content>
                </DropdownMenu.Root>
                {#if fleetUntil}<Button size="sm" variant="ghost" disabled={!canDecide || closeFleet.isPending} onclick={() => void run("Access closed for all hosts", closeFleet.mutateAsync())}>Close now</Button>{/if}
              {/snippet}
            </SettingsRow>
            {#each hosts as host (host.id)}
              <div class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-row>
                <div class="min-w-0 flex-1 basis-48">
                  <p class="break-words font-mono text-body font-medium"><HostName name={host.fqdn} /></p>
                  <p class="text-body-sm text-muted-foreground">Open until {time(host.insecure_enabled_until!)}</p>
                </div>
                <div class="flex items-center gap-1">
                  <InsecureWindowPopover label="Extend" variant="ghost" size="sm" heading="Extend open access" confirmLabel="Extend" from={host.insecure_enabled_until} endLabel="Extend to" disabled={!canDecide} onConfirm={async (duration_minutes) => { await extend.mutateAsync({ id: host.id, duration_minutes }); toast.success("Access extended"); }} />
                  <!-- While all hosts are let in, closing one would only last until its next request. -->
                  <Button size="sm" variant="ghost" disabled={!canDecide || !!fleetUntil || close.isPending} title={fleetUntil ? "Close access for all hosts first" : undefined} aria-label="Close access of {host.fqdn}" onclick={() => void run("Access closed", close.mutateAsync({ id: host.id }))}>Close</Button>
                </div>
              </div>
            {/each}
          </Panel>
        {/if}
      </Section>

      {#if summary.data}
        <Section title="Allowed domains">
          {#if domains.length === 0}<p class="text-body text-muted-foreground">None. A request offers to allow its whole domain.</p>
          {:else}
            <Panel as="ul" label="Allowed domains">
              {#each domains as domain (domain.id)}
                <li class="flex items-center gap-4 px-4 py-3">
                  <div class="min-w-0 flex-1"><p class="break-all font-mono text-body font-medium">*.{domain.domain}</p><p class="text-body-sm text-muted-foreground">{domain.enabled_until === null ? "No end" : `Until ${time(domain.enabled_until)}`}</p></div>
                  <Button size="sm" variant="ghost" disabled={!canDecide || removeDomain.isPending} aria-label="Remove {domain.domain}" onclick={() => void run("Domain removed", removeDomain.mutateAsync({ id: domain.id }))}>Remove</Button>
                </li>
              {/each}
            </Panel>
          {/if}
        </Section>
      {/if}
    </div>
    <Sheet.Footer>
      {#if anything}<Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" disabled={!canDecide || closeAll.isPending} title="Closes every host, all hosts and every domain" onclick={() => void run("All access closed", closeAll.mutateAsync())}>Close all access</Button>{/if}
      <Button onclick={() => { open = false; onOpenChange?.(false); }}>Done</Button>
    </Sheet.Footer>
  </Sheet.Content>
</Sheet.Root>

<ConfirmDialog
  bind:open={fleetGate.open}
  title="Open access for all hosts?"
  description="Every host that is not trusted gets the fleet's sign-ins without asking{fleetEnd ? `, until ${time(fleetEnd)}` : ''}."
  confirmLabel="Open for all"
  busyLabel="Opening…"
  busy={fleetGate.busy}
  error={fleetGate.error}
  onConfirm={() => fleetGate.confirm(saveFleet, "Could not open access")}
  onClose={() => fleetGate.cancel()}
/>
