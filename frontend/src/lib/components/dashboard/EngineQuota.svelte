<script lang="ts">
  /**
   * Quota by engine: one block per switched-on engine, the pool the way Accounts judges it, as key
   * figures (`FigureRow`) beside a small pace picture (`PaceSparkline`; operator decision 2026-12-16).
   * Logins (a badge only for a problem), the 5-hour and the long window as the mean of the usable accounts
   * that report them (an unmeasured account is never 0 %), the next reset with the account that gets
   * its quota back first, and the server's pace verdict. Bars stay `primary` and "Near quota" stays
   * muted unless the operator has to act before the reset: no account has room left, or the forecast
   * runs out before the reset (`quotaWarns`, contract rule `quota_colour`). Each row links to its
   * engine's tab on Accounts, where every account is listed; the picture to its pace forecast. A
   * chart that does not load leaves the picture out: the figures carry the answer, Accounts names it.
   *
   * Pace is its own query: its failure never blanks usage, and an engine the server does not pace
   * shows a dash. A polite region announces only a verdict change.
   */
  import { untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { Figure, FigureRow, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import PaceSparkline from "#lib/components/accounts/PaceSparkline.svelte";
  import { ENGINE_META, engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { paceChartQuery, paceQuery, type PaceVerdict, type ProviderAccount } from "#lib/api/accounts.ts";
  import { accessDenied, errorText, loadFailure } from "#lib/api/access-denied.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { periodElapsedPercent } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { enginePools, poolAtLimit, type EnginePool } from "#lib/components/accounts/account-state.ts";
  import { quotaWords } from "#lib/verdict/quota.ts";
  import { InfoIcon } from "#lib/verdict/tone-icons.ts";
  import { VERDICTS, paceEngines, verdictAnnouncement } from "#lib/components/accounts/pace.ts";
  import UsageMeter from "./UsageMeter.svelte";
  import {
    coverageText, engineLogins, engineNextReset, engineReading, engineSessions, engineWindows, extraWindowsText, noUsageText, paceDetail,
    type EngineWindow,
  } from "./overview";

  type Props = {
    accounts: ProviderAccount[] | undefined;
    loading?: boolean;
    error?: string | Error | null;
    onRetry?: () => void;
  };
  let { accounts, loading = false, error = null, onRetry }: Props = $props();
  const fleet = useFleetEngines();
  const pace = paceQuery();
  const charts = paceChartQuery();
  const chartOf = (engine: Engine) => charts.data?.engines?.[engine] ?? null;

  type Row = { engine: Engine; pool: EnginePool | null };
  const rows = $derived.by<Row[] | undefined>(() => {
    if (!accounts) return undefined;
    const pools = enginePools(accounts.filter((account) => $fleet.isEnabled(account.engine)));
    // A switched-on engine without accounts is a row too, once the fleet's engines are known.
    const engines = $fleet.known ? $fleet.enabled : pools.map((pool) => pool.engine);
    return engines.map((engine) => ({ engine, pool: pools.find((pool) => pool.engine === engine) ?? null }));
  });

  const paced = $derived(new Map(paceEngines(pace.data, $fleet.enabled).map((p) => [p.engine, p])));
  const paceStale = $derived(pace.isError && Boolean(pace.data));
  const paceComputed = $derived([...paced.values()].map((p) => p.computed_at).filter(Boolean).sort()[0] ?? null);

  let announced: Map<string, PaceVerdict> | null = null;
  let announcement = $state("");
  $effect(() => {
    const list = [...paced.values()];
    if (!pace.data) return;
    untrack(() => {
      const text = verdictAnnouncement(announced, list, engineLabel);
      if (text) announcement = text;
      announced = new Map([...(announced ?? []), ...list.map((p) => [p.engine, p.verdict] as const)]);
    });
  });

  // Colour by consequence (C1, D-17): Too hot runs dry within 24 h or before the next weekly reset,
  // so the operator has to act; Tight (a dry span after a refill) and quota that expires unused are
  // information and read in ink.
  const VERDICT_TONE: Record<PaceVerdict, string> = {
    hot: "text-warning",
    tight: "text-foreground",
    room: "text-foreground",
    on_course: "text-foreground",
    unknown: "text-muted-foreground",
  };
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  // The list's own states, as a table's would be: refused, failed (with the last data kept), loading, empty.
  const denial = $derived(accessDenied(error));
  const message = $derived(errorText(error));
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

<!-- Every engine suspended is the page's own state: this list is not mounted then. -->
{#if denial}
  <StateBlock state="denied" capability={denial.capability} />
{:else if message}
  <StateBlock state="error" message={rows?.length ? `Refresh failed. Showing previously loaded data. ${message}` : message} {onRetry} />
{/if}
{#if !denial && loading && !rows?.length}
  <StateBlock state="loading" message="Loading quota by engine" rows={2} />
{:else if !denial && !message && (!rows || rows.length === 0)}
  <StateBlock state="empty" message="No accounts for switched-on engines" description="Add an account for a switched-on engine in Accounts.">
    {#snippet action()}<Button variant="outline" href={resolve("accounts")}>Go to Accounts</Button>{/snippet}
  </StateBlock>
{:else if !denial && rows?.length}
  <ul class="flex flex-col divide-y" aria-label="Quota by engine">
    {#each rows as entry (entry.engine)}
      <li class="py-4 first:pt-0 last:pb-0">{@render engineRow(entry)}</li>
    {/each}
  </ul>
{/if}

{#if pace.isError && !pace.data && !(accessDenied(error) && accessDenied(pace.error))}
  <div class="mt-2">
    <StateBlock state="error" cause={pace.error} message={String(loadFailure(pace.error, "Could not load quota pace") ?? "Could not load quota pace")} onRetry={() => pace.refetch()} />
  </div>
{:else if paceStale}
  <!-- The last result stays on screen and the next refresh repairs it: polite and muted, not an alert (C1, C-8). -->
  <p class="mt-2 flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground" role="status" data-testid="pace-stale">
    <InfoIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="info" />
    Could not refresh quota pace, showing the last result.
    <Button size="sm" variant="outline" onclick={() => pace.refetch()} disabled={pace.isFetching}>Retry quota pace</Button>
  </p>
{/if}
{#if rows?.length}
  <p class="mt-2 text-caption text-muted-foreground" data-testid="quota-scope">
    Each figure is the average of the engine's usable accounts as they last reported; the tick marks how far the window has run.
    {#if paceComputed}Pace computed <Timestamp value={paceComputed} live />.{/if}
  </p>
{/if}

{#snippet usage(engine: Engine, window: EngineWindow | null, column: string, calm: boolean, extraWindows: string, fallback: string, testId: string, more?: import("svelte").Snippet)}
  <Figure label={window && window.short !== column ? window.short : column} testId={testId}>
    {#if window}
      {Math.round(window.value)}%
    {:else}
      <span class="text-body font-normal text-muted-foreground" aria-label={fallback === "—" ? "No reading" : undefined}>{fallback}</span>
    {/if}
    {#snippet extra()}
      {#if window}
        {@const coverage = coverageText(window)}
        <dd class="w-36 max-w-full pt-1">
          <UsageMeter ariaLabel={`${engineLabel(engine)} ${window.short}`} usedPercent={window.value} ariaValueText={`${Math.round(window.value)}% used`} elapsedPercent={window.elapsed} tone={calm ? "calm" : "level"} />
        </dd>
        {#if coverage}<dd class="text-caption text-muted-foreground">{coverage}</dd>{/if}
        <!-- Windows beyond the two figures (Kimi Code's two monthly ones) are one caption. -->
        {#if extraWindows}<dd class="text-caption text-muted-foreground" data-testid="extra-windows">{extraWindows}</dd>{/if}
      {/if}
      {@render more?.()}
    {/snippet}
  </Figure>
{/snippet}

{#snippet engineRow(entry: Row)}
  {@const meta = ENGINE_META[entry.engine]}
  {@const pool = entry.pool}
  <!-- No account, no pace: a verdict about an empty pool says nothing (review 2, P2-7). -->
  {@const p = pool ? paced.get(entry.engine) : undefined}
  {@const chart = pool ? chartOf(entry.engine) : null}
  <div class="flex flex-col gap-x-8 gap-y-3 lg:flex-row lg:items-start" data-testid="engine-quota" data-engine={entry.engine}>
    <div class="flex min-w-0 flex-col gap-1 lg:w-44 lg:shrink-0">
      <a href={resolve(`accounts?engine=${entry.engine}`)} class="inline-flex items-center gap-2 text-body font-medium hover:underline pointer-coarse:min-h-11">
        <span class={cn("h-2 w-2 shrink-0 rounded-full", meta.color)} aria-hidden="true"></span>{meta.label}
      </a>
      <p class="text-body-sm text-muted-foreground" data-testid="engine-accounts">
        {#if pool}{plural(pool.accounts.length, "account", "accounts")}{#if engineSessions(pool) > 0}{" · "}{plural(engineSessions(pool), "session", "sessions")}{/if}{:else}No account{/if}
      </p>
      <div class="text-body-sm" data-testid="engine-logins">
        {#if pool}
          {@const logins = engineLogins(pool)}
          {#if logins.problem && logins.href}
            <a href={resolve(logins.href)} class="rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center" data-testid="engine-logins-link"><Badge variant={logins.tone === "danger" ? "danger" : "warning"} class="whitespace-nowrap hover:underline">{logins.text}</Badge></a>
          {:else if logins.problem}
            <Badge variant={logins.tone === "danger" ? "danger" : "warning"} class="whitespace-nowrap">{logins.text}</Badge>
          {:else}
            <span class="text-muted-foreground">Sign-in {logins.text}</span>
          {/if}
        {:else}
          <a href={resolve(`accounts?engine=${entry.engine}`)} class="text-primary underline-offset-2 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">Add an account<span class="sr-only">&nbsp;for {meta.label}</span></a>
        {/if}
      </div>
    </div>

    {#if pool}
      {@const windows = engineWindows(pool, periodElapsedPercent)}
      {@const reading = engineReading(pool)}
      <!-- Colour by consequence (quotaWarns): only an engine that runs out before the reset, or has no room at all, warns. -->
      {@const quota = quotaWords({ verdict: p?.verdict ?? null, noRoom: pool.nearQuota, atLimit: poolAtLimit(pool), pooled: pool.pooled })}
      {@const calm = !quota?.warns}
      {@const none = !windows.short && !windows.long ? noUsageText(pool) : "—"}
      {@const reset = engineNextReset(pool, windows)}
      {#snippet longMore()}
        {#if quota && (windows.long || windows.short)}
          <dd class={cn("text-caption", quota.warns ? "font-medium text-warning" : "text-muted-foreground")} data-testid="engine-quota-words" data-warns={quota.warns}>{quota.text}</dd>
        {/if}
        {#if reading.stale && reading.oldest}
          <dd class="text-caption text-muted-foreground" data-testid="engine-stale">Last known, read <Timestamp value={reading.oldest} compact /></dd>
        {/if}
      {/snippet}
      <FigureRow label={`${meta.label} quota`} class="min-w-0 flex-1 gap-x-8 gap-y-4">
        {#if windows.short || !windows.long}
          {@render usage(entry.engine, windows.short, "5-hour", calm, "", windows.long ? "—" : none, "engine-short")}
        {/if}
        {@render usage(entry.engine, windows.long, "Weekly", calm, extraWindowsText(windows.extra), "—", "engine-long", longMore)}
        <Figure label="Next reset" testId="engine-reset">
          {#if reset}
            <Timestamp value={reset.at} compact />
          {:else}
            <span class="text-muted-foreground" aria-label="No reset time known">—</span>
          {/if}
          {#snippet extra()}
            {#if reset}<dd class="text-caption text-muted-foreground" data-testid="reset-account">{[reset.window === "5-hour" ? "5-hour window" : "", reset.account ?? ""].filter(Boolean).join(": ") || `${reset.window} window`}</dd>{/if}
          {/snippet}
        </Figure>
        <Figure label="Pace" testId="engine-pace">
          {#if p}
            {@const verdict = VERDICTS[p.verdict] ?? VERDICTS.unknown}
            <a href={resolve(`accounts?engine=${entry.engine}#pace-${entry.engine}`)} class={cn("underline-offset-2 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center", VERDICT_TONE[p.verdict] ?? VERDICT_TONE.unknown)}>{verdict.label}<span class="sr-only">, quota pace details for {meta.label} in Accounts</span></a>
          {:else if pace.isPending}
            <Skeleton class="h-5 w-20" />
          {:else}
            <span class="text-muted-foreground" aria-label="No pace for this engine">—</span>
          {/if}
          {#snippet extra()}
            {#if p}
              {@const detail = paceDetail(p, (VERDICTS[p.verdict] ?? VERDICTS.unknown).label, pool.nearQuota)}
              {#if detail}<dd class="max-w-56 text-caption text-muted-foreground">{detail}</dd>{/if}
              <!-- Too hot carries its action (D-17). -->
              {#if p.verdict === "hot" && p.text.action}<dd class="max-w-56 text-caption text-foreground" data-testid="engine-pace-action">{p.text.action}</dd>{/if}
              <!-- A full bar beside "On course" is no contradiction when the window resets first: say so, once (FR-14, C-4). -->
              {#if pool.nearQuota && (p.verdict === "on_course" || p.verdict === "room")}<dd class="text-caption text-muted-foreground" data-testid="pace-explains">Resets before it runs out</dd>{/if}
            {/if}
          {/snippet}
        </Figure>
      </FigureRow>
      {#if chart}
        <PaceSparkline {chart} label={meta.label} href={resolve(`accounts?engine=${entry.engine}#pace-${entry.engine}`)} class="w-full lg:w-60 lg:shrink-0" />
      {/if}
    {/if}
  </div>
{/snippet}
