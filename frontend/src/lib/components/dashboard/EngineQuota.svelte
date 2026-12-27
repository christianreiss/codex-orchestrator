<script lang="ts">
  /**
   * Usage: one row per switched-on engine, its accounts judged as one pool the way Accounts does it. The
   * 5-hour and the long window are the mean of the usable accounts that report them (an unmeasured
   * account is never 0 %) beside the fullest one, then the next reset, the server's pace verdict and a
   * small picture of it, all pictures on one time axis.
   * Bars stay `primary` unless the operator has to act before the reset: no account has room left, or
   * the forecast runs out first (`quotaWarns`, contract rule `quota_colour`). The row opens its engine
   * on Accounts, the picture its pace forecast.
   *
   * Pace is its own query: its failure never blanks usage, and an engine the server does not pace
   * shows a dash. A polite region announces only a verdict change.
   */
  import { untrack, type Snippet } from "svelte";
  import { resolve } from "$app/paths";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { Panel, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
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
  import { VERDICTS, inPercent, paceEngines, verdictAnnouncement } from "#lib/components/accounts/pace.ts";
  import UsageMeter from "./UsageMeter.svelte";
  import {
    coverage, engineLogins, engineNextReset, engineReading, engineSessions, engineWindows, extraWindowsText, noUsageText, onOneAxis, paceDetail,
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
  const pictures = $derived(onOneAxis(charts.data?.engines));
  /** One engine with a picture keeps its column for all, so the figures stay aligned. */
  const anyChart = $derived(Object.keys(pictures).length > 0);

  type Row = { engine: Engine; pool: EnginePool | null };
  const rows = $derived.by<Row[] | undefined>(() => {
    if (!accounts) return undefined;
    const pools = enginePools(accounts.filter((account) => $fleet.isEnabled(account.engine)));
    // A switched-on engine without accounts is a row too, once the fleet's engines are known.
    const engines = $fleet.known ? $fleet.enabled : pools.map((pool) => pool.engine);
    return engines.map((engine) => ({ engine, pool: pools.find((pool) => pool.engine === engine) ?? null }));
  });

  const paced = $derived(new Map(paceEngines(pace.data, $fleet.enabled).map((p) => [p.engine, p])));
  /** A bar that shows how much of its period has passed. */
  const anyMark = $derived((rows ?? []).some(({ pool }) => {
    if (!pool) return false;
    const windows = engineWindows(pool, periodElapsedPercent);
    return [windows.short, windows.long].some((window) => window?.elapsed != null);
  }));
  const paceStale = $derived(pace.isError && Boolean(pace.data));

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
  /** One row, its four figures and its picture: the loading rows are built from the same parts. Narrow, the Pace word alone leads to the forecast. */
  const ROW = "flex flex-col gap-x-8 gap-y-3 px-[min(1rem,5vw)] py-3.5 @3xl:flex-row @3xl:items-start";
  const CELLS = "grid min-w-0 flex-1 grid-cols-[repeat(auto-fit,minmax(min(100%,max(8.5rem,34%)),1fr))] items-start gap-x-[min(2rem,6vw)] gap-y-3 @3xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)]";
  const PICTURE = "hidden @3xl:block @3xl:w-36 @3xl:shrink-0 @5xl:w-52";
  const FACTS = "fact-line text-caption text-muted-foreground [overflow-wrap:anywhere]";
  const expected = $derived<(Engine | null)[]>($fleet.known ? $fleet.enabled : [null, null, null, null]);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  // The list's own states, as a table's would be: refused, failed (with the last data kept), loading, empty.
  const denial = $derived(accessDenied(error));
  const message = $derived(errorText(error));
  // Accounts and pace lost for one reason: the accounts' block says it and its Retry asks for both (INT-7).
  const paceSaid = $derived(!!message && !rows?.length && pace.isError && message.includes(errorText(pace.error) ?? message));
  const retryBoth = () => { onRetry?.(); if (paceSaid) void pace.refetch(); };
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

<!-- Every engine suspended is the page's own state: this list is not mounted then. -->
{#if denial}
  <StateBlock state="denied" capability={denial.capability} />
{:else if message}
  <div class="mb-3"><StateBlock state={rows?.length ? "stale" : "error"} {message} onRetry={retryBoth} /></div>
{/if}
{#if !denial && loading && !rows?.length}
  <!-- The rows as they will be, one per engine, so what follows stays where it is when they arrive. -->
  <Panel>
    <div class="divide-y animate-in fade-in-0 fill-mode-backwards delay-150 duration-300" role="status" aria-label="Loading usage">
      {#each expected as engine, index (engine ?? index)}
        <div class={ROW}>
          <div class="flex min-w-0 items-start gap-3 @3xl:w-40 @3xl:shrink-0">
            {#if engine}<EngineMark {engine} class="mt-0.5 h-5 w-5 opacity-40" />{:else}<Skeleton class="mt-0.5 h-5 w-5" />{/if}
            <div><p class="flex h-[1lh] items-center text-body"><Skeleton class="h-3.5 w-20" /></p><p class="flex h-[1lh] items-center text-caption"><Skeleton class="h-3 w-28" /></p></div>
          </div>
          <div class={CELLS}>
            {#each Array(4) as _, cell (cell)}
              <div><p class="flex h-[1lh] items-center text-caption"><Skeleton class="h-3 w-16" /></p><p class="flex h-[1lh] items-center text-body"><Skeleton class="h-2.5 w-full" /></p><p class={cn("text-caption", cell > 1 ? "h-[1lh]" : "@3xl:h-[1lh]")}></p></div>
            {/each}
          </div>
          <div class={PICTURE} aria-hidden="true"></div>
        </div>
      {/each}
    </div>
  </Panel>
  <p class="mt-2 h-[1lh] text-caption" aria-hidden="true"></p>
{:else if !denial && !message && (!rows || rows.length === 0)}
  <StateBlock state="empty" message="No accounts yet" description="Add an account for a switched-on engine.">
    {#snippet action()}<Button variant="outline" href={resolve("accounts")}>Go to Accounts</Button>{/snippet}
  </StateBlock>
{:else if !denial && rows?.length}
<div class="@container">
  <Panel as="ul" label="Usage by engine">
    {#each rows as entry (entry.engine)}{@render engineRow(entry)}{/each}
  </Panel>
  <!-- What the marks mean, once, where they are: a title on a mark is out of reach under the row's link (NAV-2). -->
  {#if anyMark || anyChart}
    <p class="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 px-[min(1rem,5vw)] text-caption text-muted-foreground" data-testid="usage-legend">
      {#if anyMark}<span class="flex items-center gap-1.5"><span class="h-3 w-0.5 rounded-full bg-foreground" aria-hidden="true"></span>Time passed in the period</span>{/if}
      {#if anyChart}
        <span class="hidden items-center gap-1.5 @3xl:flex"><span class="w-4 border-t-2 border-foreground" aria-hidden="true"></span>Usage so far</span>
        <span class="hidden items-center gap-1.5 @3xl:flex"><span class="w-4 border-t-2 border-dashed border-foreground/70" aria-hidden="true"></span>Forecast</span>
      {/if}
    </p>
  {/if}
</div>
{/if}

{#if paceSaid}<!-- said above -->
{:else if pace.isError && !pace.data && !(accessDenied(error) && accessDenied(pace.error))}
  <div class="mt-3">
    <StateBlock state="error" cause={pace.error} message={String(loadFailure(pace.error, "Could not load quota pace") ?? "Could not load quota pace")} onRetry={() => pace.refetch()} />
  </div>
{:else if paceStale}
  <!-- The last result stays on screen and the next refresh repairs it: polite and muted, not an alert (C1, C-8). -->
  <p class="mt-3 flex flex-wrap items-center gap-2 text-body-sm text-muted-foreground" role="status" data-testid="pace-stale">
    <InfoIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="info" />
    Could not refresh quota pace, showing the last result.
    <Button size="sm" variant="outline" onclick={() => pace.refetch()} disabled={pace.isFetching}>Retry quota pace</Button>
  </p>
{/if}

{#snippet cell(label: string, testId: string, value: Snippet, more?: Snippet)}
  <div class="min-w-0" data-testid={testId}>
    <dt class="text-caption text-muted-foreground">{label}</dt>
    <dd class="text-body font-medium tabular-nums" data-testid="figure-value">{@render value()}</dd>
    {@render more?.()}
  </div>
{/snippet}

<!-- An account's name stays in one piece: it goes to the next line whole and is cut only where it is longer than the column. -->
{#snippet whole(name: string)}<span class="inline-block max-w-full align-bottom sm:truncate">{name}</span>{/snippet}

{#snippet usage(engine: Engine, window: EngineWindow | null, column: string, calm: boolean, extraWindows: string, fallback: string, testId: string, more?: Snippet, span = false)}
  <!-- Name and value share a line over the bar, so four engines read as one table. -->
  <div class={cn("grid min-w-0 grid-cols-[1fr_auto] items-baseline gap-x-2", span && "col-[1/-1] @3xl:col-span-2")} data-testid={testId}>
    <dt class="text-caption text-muted-foreground">{window && window.short !== column ? window.short : column}</dt>
    <dd class={cn("tabular-nums", window ? "text-body font-semibold" : "text-body-sm text-muted-foreground")} data-testid="figure-value">
      {#if window}{Math.round(window.value)}%{:else}<span aria-label={fallback === "—" ? "No reading" : undefined}>{fallback}</span>{/if}
    </dd>
    {#if window}
      {@const read = coverage(window)}
      <dd class="col-span-2 pt-1.5">
        <UsageMeter inline ariaLabel={`${engineLabel(engine)} ${window.short}`} usedPercent={window.value} ariaValueText={`${Math.round(window.value)}% used`} elapsedPercent={window.elapsed} tone={calm ? "calm" : "level"} />
      </dd>
      {#if read}
        <dd class={cn(FACTS, "col-span-2 pt-1")} data-testid="usage-coverage">
          <span>{read.text}</span>
          {#if read.highest}<span class="max-w-full">highest {read.highest.percent}% {@render whole(`(${read.highest.name})`)}</span>{/if}
        </dd>
      {/if}
      <!-- Windows beyond the two figures (Kimi Code's two monthly ones) are one caption. -->
      {#if extraWindows}<dd class="col-span-2 pt-1 text-caption text-muted-foreground" data-testid="extra-windows">{extraWindows}</dd>{/if}
    {/if}
    {@render more?.()}
  </div>
{/snippet}

{#snippet engineRow(entry: Row)}
  {@const meta = ENGINE_META[entry.engine]}
  {@const pool = entry.pool}
  <!-- No account, no pace: a verdict about an empty pool says nothing (review 2, P2-7). -->
  {@const p = pool ? paced.get(entry.engine) : undefined}
  {@const chart = pool ? pictures[entry.engine] : null}
  <li class={cn("group/row relative transition-colors hover:bg-muted/60", ROW)} data-testid="engine-quota" data-engine={entry.engine}>
    <div class="flex min-w-0 items-start gap-3 @3xl:w-40 @3xl:shrink-0">
      <EngineMark engine={entry.engine} class="mt-0.5 h-5 w-5" />
      <div class="min-w-0">
        <a href={resolve(`accounts?engine=${entry.engine}`)} class="rounded-sm text-body font-semibold outline-hidden after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring">{meta.label}</a>
        <p class="text-caption text-muted-foreground" data-testid="engine-accounts">
          {#if pool}{plural(pool.accounts.length, "account", "accounts")}{#if engineSessions(pool) > 0}{" · "}{plural(engineSessions(pool), "session", "sessions")}{/if}{:else}No account{/if}
        </p>
        <div class="text-caption empty:hidden" data-testid="engine-logins">
          {#if pool}
            {@const logins = engineLogins(pool)}
            {#if logins.problem}
              {@const ink = logins.tone === "danger" ? "font-medium text-destructive" : "font-medium text-warning"}
              {#if logins.href}<a href={resolve(logins.href)} class={cn("relative z-10 rounded-sm underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center", ink)} data-testid="engine-logins-link">{logins.text}</a>{:else}<span class={ink}>{logins.text}</span>{/if}
            {:else}<span class="sr-only">Sign-in {logins.text}</span>{/if}
          {:else}
            <a href={resolve(`accounts?engine=${entry.engine}`)} class="relative z-10 font-medium text-primary underline-offset-2 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">Add an account<span class="sr-only">&nbsp;for {meta.label}</span></a>
          {/if}
        </div>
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
      {@const several = pool.accounts.filter((account) => account.state === "enabled").length > 1}
      {#snippet longMore()}
        {#if quota && (windows.long || windows.short)}
          <dd class={cn("col-span-2 pt-1 text-caption", quota.warns ? "font-medium text-warning" : "text-muted-foreground")} data-testid="engine-quota-words" data-warns={quota.warns}>{quota.text}</dd>
        {/if}
        {#if reading.stale && reading.oldest}
          <dd class="col-span-2 pt-1 text-caption text-muted-foreground" data-testid="engine-stale">Last known, read <Timestamp value={reading.oldest} compact /></dd>
        {/if}
      {/snippet}
      {#snippet resetValue()}
        {#if reset}<Timestamp value={reset.at} compact />{:else}<span class="text-muted-foreground" aria-label="No reset time known">—</span>{/if}
      {/snippet}
      {#snippet resetMore()}
        <!-- With several accounts the reset gives only one of them its quota back: say which. -->
        {@const only = reset?.account && several ? reset.account : ""}
        {#if only || reset?.window === "5-hour"}
          <dd class={FACTS} data-testid="reset-account">
            {#if reset?.window === "5-hour"}<span>5-hour window</span>{/if}
            {#if only}<span class="line-clamp-2 max-w-full">{only} only</span>{/if}
          </dd>
        {/if}
      {/snippet}
      {#snippet paceValue()}
        {#if p}
          {@const verdict = VERDICTS[p.verdict] ?? VERDICTS.unknown}
          <a href={resolve(`accounts?engine=${entry.engine}#pace-${entry.engine}`)} class={cn("relative z-10 rounded-sm underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3.5", VERDICT_TONE[p.verdict] ?? VERDICT_TONE.unknown)}>{verdict.label}<span class="sr-only">, quota pace details for {meta.label} in Accounts</span></a>
        {:else if pace.isPending}<Skeleton class="h-4 w-16" />
        {:else}<span class="text-muted-foreground" aria-label="No pace for this engine">—</span>{/if}
      {/snippet}
      {#snippet paceMore()}
        {#if p}
          {@const detail = paceDetail(p, (VERDICTS[p.verdict] ?? VERDICTS.unknown).label, pool.nearQuota)}
          {#if detail}<dd class="text-balance text-caption text-muted-foreground">{detail}</dd>{/if}
          <!-- Too hot carries its action (D-17). -->
          {#if p.verdict === "hot" && p.text.action}<dd class="text-caption" data-testid="engine-pace-action">{inPercent(p.text.action)}</dd>{/if}
          <!-- A full bar beside "On course" is no contradiction when the window resets first: say so, once (FR-14, C-4). -->
          {#if pool.nearQuota && (p.verdict === "on_course" || p.verdict === "room")}<dd class="text-caption text-muted-foreground" data-testid="pace-explains">Resets before it runs out</dd>{/if}
        {/if}
      {/snippet}
      <!-- Two figures a line, or one where a label would not fit whole (320 px with large text). -->
      <dl class={CELLS} aria-label={`${meta.label} quota`}>
        {#if windows.short || !windows.long}
          {@render usage(entry.engine, windows.short, "5-hour", calm, "", windows.long ? "—" : none, "engine-short")}
        {/if}
        <!-- An engine with one window gives it both columns: the reset and the pace stay in line below each other. -->
        {@render usage(entry.engine, windows.long, "Weekly", calm, extraWindowsText(windows.extra), "—", "engine-long", longMore, !windows.short && Boolean(windows.long))}
        {@render cell("Next reset", "engine-reset", resetValue, resetMore)}
        {@render cell("Pace", "engine-pace", paceValue, paceMore)}
      </dl>
      {#if chart}
        <PaceSparkline {chart} label={meta.label} href={resolve(`accounts?engine=${entry.engine}#pace-${entry.engine}`)} class={cn("relative z-10", PICTURE)} />
      {:else if anyChart}<div class={PICTURE} aria-hidden="true"></div>{/if}
    {/if}
  </li>
{/snippet}
