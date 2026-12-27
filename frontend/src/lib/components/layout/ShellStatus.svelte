<script lang="ts">
  /**
   * What is true for the whole console right now and is not normal: live updates are interrupted, access
   * requests cannot be checked, access is open for every host, an appearance change could not be saved.
   * Nothing is rendered while all is well.
   *
   * It stands at the foot of the sidebar and, on a phone, as one line above the tab bar. None of it
   * is a warning unless the operator has to act (operator rule C1): a dropped connection reconnects and
   * open access closes by themselves.
   */
  import Lock from "@lucide/svelte/icons/lock";
  import LockOpen from "@lucide/svelte/icons/lock-open";
  import Pause from "@lucide/svelte/icons/pause";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import WifiOff from "@lucide/svelte/icons/wifi-off";
  import { slide } from "svelte/transition";
  import { prefersReducedMotion } from "svelte/motion";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { accessDenied, accessDeniedText } from "#lib/api/access-denied.ts";
  import { insecureSummaryQuery } from "#lib/api/insecure.ts";
  import { insecureApprovalsPendingQuery } from "#lib/api/overview.ts";
  import { shownFailures } from "#lib/components/page/shown-failures.svelte.ts";
  import { fleetOpenText } from "#lib/components/hosts/access-decision.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { updatesMissing, wsStatus } from "#lib/stores/ws-status.ts";
  import { base } from "#lib/utils/base-path.ts";
  import { formatDateTime, formatTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { DangerIcon } from "#lib/verdict/tone-icons.ts";
  import type { AppearanceControl } from "./appearance.svelte";

  type Props = { appearance: AppearanceControl; /** Icons only (the collapsed sidebar). */ rail?: boolean; class?: string };
  let { appearance, rail = false, class: className }: Props = $props();

  // Open access for all hosts is a state of the whole fleet; a single host's open access shows on
  // Hosts. From the fleet-wide summary, kept current by `host.updated` and `insecure.*`.
  const insecureSummary = insecureSummaryQuery();
  const fleetWindowUntil = $derived.by(() => {
    const fleet = insecureSummary.data?.fleet_window;
    return fleet?.open ? (fleet.until ?? null) : null;
  });
  // The end as a local clock time, not a countdown (D-14); the date joins it when the window ends on
  // another day. The row leaves at that instant even if the summary has not been refetched yet.
  let fleetWindowEnded = $state(false);
  $effect(() => {
    const end = fleetWindowUntil ? Date.parse(fleetWindowUntil) : NaN;
    fleetWindowEnded = false;
    if (Number.isNaN(end)) return;
    const timer = setTimeout(() => (fleetWindowEnded = true), Math.min(Math.max(0, end - Date.now()), 2 ** 31 - 1));
    return () => clearTimeout(timer);
  });
  const fleetWindowEnd = $derived.by(() => {
    if (!fleetWindowUntil || fleetWindowEnded) return null;
    const end = new Date(fleetWindowUntil);
    const format = end.toDateString() === new Date().toDateString() ? formatTime : formatDateTime;
    return { zoned: format(end), shown: format(end, { zone: false }) };
  });

  // Hosts asking for access are a count on the Hosts entry; that they cannot be checked is said here, or the
  // missing count would read as "nobody asks". Only for an operator who may answer (D-8), and not where the page
  // already says it with its one Retry: on the Overview in Needs you, elsewhere while the page itself could not
  // load, which has the same cause. A refusal (403) gets no Retry.
  const approvals = insecureApprovalsPendingQuery();
  const accessCheck = $derived.by(() => {
    if (!approvals.isError || !$authStore.can("hosts.activate_insecure") || page.url.pathname.replace(base, "") === "/dashboard") return null;
    const denial = accessDenied(approvals.error);
    if (denial) return { denied: accessDeniedText(denial.capability) };
    return shownFailures.any ? null : { denied: null };
  });

  // Connected is the normal state and takes no room. Only "Updates paused", which needs a reload,
  // keeps the warning ink.
  const connection = $derived.by(() => {
    if ($wsStatus === "open") return null;
    if ($wsStatus === "idle" || $wsStatus === "connecting") return { icon: RefreshCw, warn: false, label: "Connecting", detail: "Connecting to live updates" };
    if ($wsStatus === "closed") return { icon: WifiOff, warn: false, label: "Reconnecting", detail: "Live updates dropped and reconnect by themselves; displayed information may be stale until then" };
    return { icon: Pause, warn: true, label: "Updates paused", detail: "Live updates are disabled; reload to refresh displayed information" };
  });
  // `updatesMissing` waits a moment, so a page load or a quick reconnect does not flash a row and move the
  // others. The status region reports the actual state. Silent where the page says it, or could not load for the same reason.
  const shownConnection = $derived($updatesMissing && !shownFailures.updates && !(shownFailures.any && $wsStatus !== "disabled") ? connection : null);

  const row = "flex min-h-8 w-full items-center rounded-md text-left text-body-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring";
  const cell = "grid h-8 w-9 shrink-0 place-items-center";
  const motion = $derived({ duration: prefersReducedMotion.current ? 0 : 160 });
</script>

<p class="sr-only" role="status">{connection?.detail ?? "Live updates connected"}</p>
<div class={cn("empty:hidden", className)}>
  {#if shownConnection}
    {@const Icon = shownConnection.icon}
    {#if shownConnection.warn}
      <button transition:slide={motion} type="button" class={cn(row, "text-warning hover:bg-foreground/5 pointer-coarse:min-h-11")} title="Live updates are off: reload to see what changed" onclick={() => location.reload()} data-testid="shell-connection">
        <span class={cell}><Icon class="h-4 w-4" aria-hidden="true" /></span><span class={cn("min-w-0", rail && "sr-only")}>{shownConnection.label}</span>{" "}<span class={cn("ml-auto pr-2.5 underline underline-offset-2", rail && "sr-only")}>Reload</span>
      </button>
    {:else}
      <p transition:slide={motion} class={cn(row, "text-muted-foreground")} title={shownConnection.detail} data-testid="shell-connection">
        <span class={cell}><Icon class="h-4 w-4" aria-hidden="true" /></span><span class={cn("min-w-0 truncate", rail && "sr-only")}>{shownConnection.label}</span>
      </p>
    {/if}
  {/if}
  {#if accessCheck?.denied}
    <p transition:slide={motion} class={cn(row, "text-muted-foreground")} title={accessCheck.denied} data-testid="access-alert-denied">
      <span class={cell}><Lock class="h-4 w-4" aria-hidden="true" /></span><span class={cn("min-w-0", rail && "sr-only")}>Access requests: no access</span>
    </p>
  {:else if accessCheck}
    <button transition:slide={motion} type="button" class={cn(row, "text-destructive hover:bg-foreground/5 pointer-coarse:min-h-11")} title="Hosts asking for access may not be shown" onclick={() => void approvals.refetch()}>
      <span class={cell}><DangerIcon class="h-4 w-4" /></span><span class={cn("min-w-0", rail && "sr-only")}>Access check failed</span>{" "}<span class={cn("ml-auto pr-2.5 underline underline-offset-2", rail && "sr-only")}>Retry</span>
    </button>
  {/if}
  {#if fleetWindowEnd}
    <!-- Opens Host access on the row for all hosts, where Close now is. The name starts with the visible
         words and adds the contract's sentence (access.open_fleet, as on Android) with the time zone. -->
    <a transition:slide={motion} href={resolve("hosts?insecure=fleet")} class={cn(row, "text-foreground hover:bg-foreground/5")} title={fleetOpenText(fleetWindowEnd.zoned)} aria-label="Open to all until {fleetWindowEnd.shown}. {fleetOpenText(fleetWindowEnd.zoned)}" data-testid="shell-fleet-access">
      <span class={cell}><LockOpen class="h-4 w-4 text-muted-foreground" aria-hidden="true" /></span><span class={cn("min-w-0", rail && "sr-only")}>Open to all until <span class="tabular-nums">{fleetWindowEnd.shown}</span></span>
    </a>
  {/if}
  {#if appearance.failed}
    <p role="alert" transition:slide={motion} class="px-2.5 py-1.5 text-body-sm text-destructive">
      {#if rail}<span class="sr-only">Could not save appearance. Previous appearance restored.</span>{:else}Could not save appearance. Previous appearance restored.{/if}
      <button type="button" class="underline underline-offset-2" onclick={() => appearance.retry()}>Retry<span class="sr-only"> appearance</span></button>
    </p>
  {/if}
</div>
