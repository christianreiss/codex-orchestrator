<script lang="ts">
  /** The hosts asking for access, each one a decision of one click. Denying turns a waiting host away, so it asks first. */
  import { flip } from "svelte/animate";
  import { slide } from "svelte/transition";
  import { HostName, Panel, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { OUTCOME_LABELS } from "#lib/stores/insecure-resolutions.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { ACCESS_ALLOW_LABEL, ACCESS_DENY_LABEL, autoDenyText } from "./access-decision.ts";
  import { parentDomain, type AccessDesk, type AccessRow } from "./access-desk.svelte.ts";
  import AllowDomainPopover from "./AllowDomainPopover.svelte";

  /** `ready`: false for the first beat of a box that opened by itself. */
  let { desk, canDecide, ready = true }: { desk: AccessDesk; canDecide: boolean; ready?: boolean } = $props();

  let target = $state<AccessRow | null>(null);
  let denyOpen = $state(false);
  /** Asks before the request is refused; the keyboard shortcut uses it too. */
  export function askDeny(row: AccessRow): void { target = row; denyOpen = true; }
  function confirmDeny(): void {
    denyOpen = false;
    // The row shows the outcome at once, so the question can close now.
    if (target) void desk.deny(target.id);
  }
</script>

{#if desk.approvals.isPending}
  <StateBlock state="loading" rows={1} />
{:else if desk.approvals.isError && desk.rows.length === 0}
  <!-- Also after a failed refresh: "nobody waits" would be a guess. -->
  <StateBlock state="error" cause={desk.approvals.error} message="Could not load the requests, so a host may be waiting" onRetry={() => void desk.approvals.refetch()} />
{:else if desk.rows.length === 0}
  <p class="text-body text-muted-foreground">No host is waiting for access.</p>
{:else}
  {#if desk.approvals.isError}<div class="mb-3"><StateBlock state="stale" cause={desk.approvals.error} message="Could not refresh the requests" onRetry={() => void desk.approvals.refetch()} /></div>{/if}
  <Panel as="ul" label="Access requests">
    {#each desk.rows as row (row.id)}
      {@const left = desk.left(row)}
      {@const domain = parentDomain(row.fqdn)}
      {@const urgent = left !== null && left < 60_000}
      <li class={cn("relative overflow-hidden px-4 py-3.5 transition-opacity duration-300", row.ghost && "pointer-events-none opacity-55")} animate:flip={{ duration: motionMs(220) }} out:slide|local={{ duration: motionMs(220) }}>
        <!-- In a narrow box the time stands under the name, which needs the whole line. -->
        <div class="flex flex-col gap-x-3 @md:flex-row @md:items-start">
          <div class="min-w-0 flex-1">
            <p class="flex items-center gap-1">
              <span class="min-w-0 break-words font-mono text-body font-semibold">{#if row.fqdn}<HostName name={row.fqdn} />{:else}Unknown host{/if}</span>
              {#if row.fqdn}<CopyButton value={row.fqdn} variant="ghost" size="icon" class="-my-1 h-7 w-7 shrink-0 pointer-coarse:-my-2 pointer-coarse:size-11" aria-label="Copy name {row.fqdn}" toastMessage="Name copied" />{/if}
            </p>
            <p class="text-body-sm text-muted-foreground">{[row.live ? "Waiting in a terminal" : "Nobody is waiting on this one", row.request_ip ? `from ${row.request_ip}` : "", desk.asked(row)].filter(Boolean).join(", ")}</p>
          </div>
          {#if row.ghost}<span class="shrink-0 text-body-sm font-medium">{OUTCOME_LABELS[row.ghost]}</span>
          {:else if left !== null}<span class={cn("shrink-0 text-body-sm tabular-nums", urgent ? "font-medium text-destructive" : "text-muted-foreground")}>{autoDenyText(left)}</span>{/if}
        </div>
        {#if !row.ghost}
          <!-- The group says whose request it answers. -->
          <div class="mt-3 flex flex-wrap items-center gap-2" role="group" aria-label="Answer the access request from {row.fqdn || "an unknown host"}">
            <Button size="sm" class="max-sm:grow" data-decision="allow" disabled={!canDecide || !ready || desk.allowingAll} onclick={() => void desk.allow(row.id)}>{ACCESS_ALLOW_LABEL}</Button>
            <Button size="sm" variant="outline" class="max-sm:grow" data-decision="deny" disabled={!canDecide || !ready || desk.allowingAll} onclick={() => askDeny(row)}>{ACCESS_DENY_LABEL}</Button>
            {#if domain}<AllowDomainPopover {domain} coveredCount={desk.covered(domain)} disabled={!canDecide || desk.allowingAll} onConfirm={(options) => desk.allowDomain(row.id, options)} />{/if}
          </div>
          <!-- The time left until the server denies it: the one thing that moves here. -->
          <span class="absolute inset-x-0 bottom-0 h-0.5 bg-secondary" aria-hidden="true"><span class={cn("block h-full transition-[width] duration-1000 ease-linear motion-reduce:transition-none", urgent ? "bg-destructive" : "bg-attention-mark")} style:width="{desk.fraction(row) * 100}%"></span></span>
        {/if}
      </li>
    {/each}
  </Panel>
{/if}

<ConfirmDialog
  bind:open={denyOpen}
  title="Deny {target?.fqdn || (target ? `host #${target.host_id}` : 'this host')}?"
  description="It gets no sign-ins now and has to ask again."
  confirmLabel={ACCESS_DENY_LABEL}
  destructive
  onConfirm={confirmDeny}
/>
