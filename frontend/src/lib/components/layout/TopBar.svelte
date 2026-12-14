<script lang="ts">
  import { onMount } from "svelte";
  import { createQuery } from "@tanstack/svelte-query";
  import * as Tooltip from "#lib/components/ui/tooltip/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import LockOpen from "@lucide/svelte/icons/lock-open";
  import Inbox from "@lucide/svelte/icons/inbox";
  import Search from "@lucide/svelte/icons/search";
  import Pause from "@lucide/svelte/icons/pause";
  import RefreshCw from "@lucide/svelte/icons/refresh-cw";
  import WifiOff from "@lucide/svelte/icons/wifi-off";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  import { getBreadcrumbs } from "#lib/nav.ts";
  import { pageLabel } from "#lib/stores/page-label.ts";
  import { commandPalette } from "#lib/stores/command-palette.ts";
  import { insecureSummaryQuery } from "#lib/api/insecure.ts";
  import { wsStatus } from "#lib/stores/ws-status.ts";
  import { feedbackApi, feedbackKeys } from "#lib/api/feedback.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { cn } from "#lib/utils/cn.ts";
  import InsecureCountdown from "#lib/components/hosts/InsecureCountdown.svelte";
  import type { AppearanceControl } from "./appearance.svelte";

  let { appearance }: { appearance: AppearanceControl } = $props();

  let modifierKey = $state("Ctrl");
  onMount(() => {
    modifierKey = /Mac|iPod|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  });

  // Unhandled orchestrator reports: open and nobody has claimed them. Kept
  // current by the `feedback.changed` invalidation; the interval only covers a
  // dropped live connection.
  const canReadFeedback = $derived($authStore.can("feedback.read"));
  const feedbackSummary = createQuery(
    () => ({
      queryKey: [...feedbackKeys.summary],
      queryFn: () => feedbackApi.summary(),
      enabled: canReadFeedback,

    }),
  );
  const openReports = $derived(canReadFeedback ? (feedbackSummary.data?.open ?? 0) : 0);

  // Open access closes by itself, so it is plain status, never a warning (operator rule C1): a
  // host's open access shows on Hosts only; open access for all hosts is a state of the whole
  // fleet and keeps one neutral chip on every route, from the fleet-wide summary (kept current by
  // the `host.updated` and `insecure.*` invalidations).
  const insecureSummary = insecureSummaryQuery();
  const fleetWindowUntil = $derived.by(() => {
    const fleet = insecureSummary.data?.fleet_window;
    return fleet?.open ? (fleet.until ?? null) : null;
  });
  const path = $derived(page.url.pathname.replace(base, "") || "/");
  // A detail page names its object (a host's FQDN) once it has loaded.
  const breadcrumbs = $derived(getBreadcrumbs(path, $pageLabel?.path === page.url.pathname ? $pageLabel.label : undefined));
  // Connected is the normal state and takes no room; only a connection that
  // may leave the page stale claims a chip ("Live state transport"). Connecting
  // and a dropped link repair themselves (the client reconnects with backoff),
  // so they are neutral information, never a warning or failure (operator rule
  // C1); only "Updates paused", which needs a reload, keeps the warning tone.
  const wsState = $derived.by(() => {
    if ($wsStatus === "open") return null;
    if ($wsStatus === "idle") return { tone: "neutral" as const, label: "Connecting", tooltip: "Waiting for live updates" };
    if ($wsStatus === "connecting") return { tone: "neutral" as const, label: "Connecting", tooltip: "Connecting to live updates" };
    if ($wsStatus === "closed") return { tone: "neutral" as const, label: "Reconnecting · data may be stale", tooltip: "Live updates dropped and reconnect by themselves; displayed information may be stale until then" };
    return { tone: "warning" as const, label: "Updates paused", tooltip: "Live updates are disabled; reload to refresh displayed information" };
  });
  // A connection that settles within the grace period never shows a chip, so
  // a page load or a quick reconnect does not flash one and shift the others.
  // Disabled live updates are a configured state and show at once. The status
  // region below always reports the actual state.
  const WS_CHIP_GRACE_MS = 1500;
  const wsDegraded = $derived($wsStatus !== "open" && $wsStatus !== "disabled");
  let wsGraceOver = $state(false);
  $effect(() => {
    if (!wsDegraded) {
      wsGraceOver = false;
      return;
    }
    const timer = setTimeout(() => (wsGraceOver = true), WS_CHIP_GRACE_MS);
    return () => clearTimeout(timer);
  });
  const wsIndicator = $derived($wsStatus === "disabled" || wsGraceOver ? wsState : null);

  // Every top-bar control shares one geometry: 36 px high, 16 px glyph, 4 px
  // corners. Status chips differ only by tone (DESIGN.md §4, shell layout).
  const chip = "inline-flex min-h-9 pointer-coarse:min-h-11 shrink-0 items-center gap-1.5 rounded border px-2 text-body-sm font-medium outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring";
  const tones = {
    neutral: "border-input bg-background text-foreground hover:bg-muted",
    info: "border-info/30 bg-info-muted text-info-muted-foreground hover:border-info/60",
    warning: "border-warning/30 bg-warning-muted text-warning-muted-foreground hover:border-warning/60",
    danger: "border-destructive/40 bg-destructive-muted text-destructive-muted-foreground hover:border-destructive/70",
  } as const;
</script>

<!-- A size container: below 16rem (a phone at 200 % text) the bar keeps one row. A lone breadcrumb is
     read, not shown (the page's h1 right below says the same) and the chips drop their words for their
     glyph and count, each keeping its name. -->
<header class="@container sticky top-0 z-30 flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b bg-card px-[min(1rem,5vw)] py-1 md:px-6">
  <nav class={breadcrumbs.length > 1 ? "min-w-0 flex-1 basis-full sm:basis-40" : "min-w-0 flex-1 basis-16 sm:basis-40 @max-[16rem]:sr-only"} aria-label="Breadcrumb">
    <ol class="min-w-0 break-words text-body leading-relaxed">
      {#each breadcrumbs as crumb, index (crumb.label + index)}
        {#if index > 0}
          <li aria-hidden="true" class="mx-1.5 inline text-muted-foreground">/</li>
        {/if}
        <li class="inline break-words">
          {#if crumb.route}
            <a href={resolve(crumb.route.slice(1))} class="rounded-sm text-muted-foreground underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center underline-offset-4 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">{crumb.label}</a>
          {:else}
            <span class="font-semibold text-foreground" aria-current="page" title={crumb.label}>{crumb.label}</span>
          {/if}
        </li>
      {/each}
    </ol>
  </nav>
  <div class="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
    <!-- Announces connection changes; the chip below is the visible cue. -->
    <p class="sr-only" role="status">{wsState?.tooltip ?? "Live updates connected"}</p>
    {#if wsIndicator}
      <Tooltip.Provider>
        <Tooltip.Root>
          <Tooltip.Trigger class={cn(chip, tones[wsIndicator.tone], "cursor-default")} aria-label={`${wsIndicator.label}: ${wsIndicator.tooltip}`}>
            {#if $wsStatus === "closed"}<WifiOff class="h-4 w-4 shrink-0" aria-hidden="true" />
            {:else if $wsStatus === "disabled"}<Pause class="h-4 w-4 shrink-0" aria-hidden="true" />
            {:else}<RefreshCw class="h-4 w-4 shrink-0" aria-hidden="true" />{/if}
            <span class="hidden sm:inline">{wsIndicator.label}</span>
          </Tooltip.Trigger>
          <Tooltip.Content>{wsIndicator.tooltip}</Tooltip.Content>
        </Tooltip.Root>
      </Tooltip.Provider>
    {/if}
    {#if fleetWindowUntil}
      <a href={resolve("hosts?insecure=1")} class={cn(chip, tones.neutral)}>
        <LockOpen class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span class="max-sm:sr-only">Open access for all hosts</span><span class="sm:hidden @max-[16rem]:hidden" aria-hidden="true">All hosts open</span><InsecureCountdown until={fleetWindowUntil} class="hidden border-0 bg-transparent p-0 font-sans tabular-nums text-current sm:inline" />
      </a>
    {/if}
    {#if openReports > 0}
      <!-- Unclaimed reports wait on triage, not on the operator (D-R5): a neutral chip in muted ink, the count unweighted. -->
      <a
        href={resolve("reports")}
        class={cn(chip, tones.neutral, "font-normal text-muted-foreground hover:text-foreground")}
        data-tone="neutral"
        aria-label={`${openReports} ${openReports === 1 ? "report" : "reports"} nobody has claimed`}
        title={`${openReports} ${openReports === 1 ? "report" : "reports"} nobody has claimed`}
      >
        <Inbox class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="tabular-nums">{openReports}</span> <span class="@max-[16rem]:sr-only">{openReports === 1 ? "report" : "reports"}</span>
      </a>
    {/if}
    <!-- Rightmost and always present, so it never moves when a chip appears. -->
    <button type="button" class="hidden h-9 w-72 shrink-0 items-center gap-2 whitespace-nowrap rounded border border-input bg-background px-3 text-body-sm text-muted-foreground outline-hidden transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring xl:flex" onclick={() => commandPalette.open()} aria-keyshortcuts="Control+K Meta+K"><Search class="h-4 w-4 shrink-0" aria-hidden="true" /><span class="min-w-0 flex-1 truncate text-left">Search fleet &amp; commands</span><kbd class="keyboard-key shrink-0">{modifierKey} K</kbd></button>
    <Button variant="outline" size="icon" class="shrink-0 text-muted-foreground xl:hidden" onclick={() => commandPalette.open()} aria-label="Open command palette"><Search class="h-4 w-4" aria-hidden="true" /></Button>
  </div>
  {#if appearance.failed}
    <p role="alert" class="flex basis-full flex-wrap items-center gap-2 text-caption text-destructive">
      Could not save appearance. Previous appearance restored.
      <button type="button" class="min-h-8 underline pointer-coarse:min-h-11" onclick={() => appearance.retry()}>Retry appearance</button>
    </p>
  {/if}
</header>
