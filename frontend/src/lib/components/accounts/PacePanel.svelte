<script lang="ts">
  /**
   * Quota pace on Accounts: per shown engine, how the pool's current burn rate fits the quota
   * left before each account resets. Every number and sentence comes from the server's pace
   * cache (`GET /admin/accounts/pace` and its chart, `GET /admin/accounts/pace/chart`); this view
   * only formats them. Top to bottom (operator decision 2026-12-16: the picture always, numbers
   * instead of sentences): the verdict with the server's one-sentence summary, the server's action
   * for a dry forecast (Too hot, Tight) and its banked-reset advice; the chart (each account and the
   * pool average from 7 days back to 7 days ahead, with every reset), always open; then one row of
   * key figures (pace now, the target band, what expires, when the pool is empty, room in the 5-hour
   * window). The finer print of a normal figure is its label's tooltip; a problem (points that
   * expire, an empty pool) keeps its lines visible. Without a chart, the older and not-counted
   * readings the chart's legend would name are listed. The method sits behind "How this is
   * calculated" in the header; a policy that is not expiring-first stays named on one line.
   */
  import { tick, untrack } from "svelte";
  import { page } from "$app/state";
  import CircleHelp from "@lucide/svelte/icons/circle-help";
  import { cn } from "#lib/utils/cn.ts";
  import { Section, StateBlock, Timestamp, FigureRow, Figure } from "#lib/components/page/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { InfoIcon } from "#lib/verdict/tone-icons.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { paceChartQuery, paceQuery, type PaceVerdict } from "#lib/api/accounts.ts";
  import type { EnginePace } from "#lib/api/accounts-pace.ts";
  import PaceChart from "./PaceChart.svelte";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import {
    VERDICTS, REASON_WORDS, agedReadings, bandLabel, bandRangeText, basisText, ceilingText, excludedRows, floorText,
    paceBandGeometry, paceEngines, rateText, roomNowText, strategyText, verdictAnnouncement, wasteRows, wasteTotalText,
  } from "./pace";

  type Props = {
    /** Engines in view: the selected engine tab on Accounts, every paced engine elsewhere. */
    engines: readonly Engine[];
    /** The engine whose distribution policy form is on the page. */
    policyEngine: Engine | null;
  };
  let { engines, policyEngine }: Props = $props();

  const query = paceQuery();
  const charts = paceChartQuery();
  const shown = $derived(paceEngines(query.data, engines));
  // A failed refresh leaves the last result on screen, marked stale. The pace names its own
  // failure above the panels; a chart failure has its own note and "Retry chart" in the panel.
  const paceStale = $derived(query.isError && Boolean(query.data));
  const stale = $derived(paceStale || (charts.isError && Boolean(charts.data)));

  // A polite announcement only when a verdict changes, never on the first load or a quiet refresh.
  let announced: Map<string, PaceVerdict> | null = null;
  let announcement = $state("");
  $effect(() => {
    const list = shown;
    if (!query.data) return;
    untrack(() => {
      const text = verdictAnnouncement(announced, list, engineLabel);
      if (text) announcement = text;
      announced = new Map([...(announced ?? []), ...list.map((p) => [p.engine, p.verdict] as const)]);
    });
  });

  /**
   * Retry the chart (ignored while a fetch runs: the button stays focusable, aria-disabled). After a
   * successful retry, focus moves into the panel onto the chart, since the button itself is gone.
   */
  async function retryChart(engine: Engine) {
    if (charts.isFetching) return;
    const result = await charts.refetch();
    if (result.isError) return;
    await tick();
    document.querySelector<HTMLElement>(`#pace-${engine} [role="slider"]`)?.focus();
  }

  /** The chart load error with its reason, as the pace error names its own. */
  function chartFailure(error: unknown): string {
    const failure = loadFailure(error, "Could not load the quota chart");
    return typeof failure === "string" ? `${failure.replace(/\.$/, "")}.` : "Could not load the quota chart: no access.";
  }

  /** The policy form follows the engine tab, so a link for another engine switches to its tab. */
  function policyHref(engine: Engine): string {
    if (engine === policyEngine) return "#account-policy";
    const params = new URLSearchParams(page.url.search);
    params.set("engine", engine);
    return `?${params.toString()}#account-policy`;
  }
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

{#snippet method(p: EnginePace)}
  <div class="max-w-prose space-y-2 text-body-sm text-muted-foreground">
    <p class="font-medium text-foreground">How this is calculated</p>
    <p>The chart shows each account's weekly usage (Grok: its reported period) from 7 days back to 7 days ahead. Left of now it is measured from the stored readings; right of now it is the forecast at the current pace. The thick line is the average of the counted accounts. At a reset an account's line drops to 0; its mark names the level reached and the points below the target that expire there.</p>
    <p>The target band runs from the lowest pool rate that lets nothing expire to the highest that never leaves the pool empty.</p>
    <p>Points are percentage points of each account's weekly window (Codex, Claude and Kimi; Grok: its reported period), added up without weighting, so an account on a bigger plan counts the same as a smaller one.</p>
    <p>Linear pace is a straight line from 0 at the start of an account's window to the target of {p.target_percent} %, the routing ceiling, at its reset. Ahead and behind compare the account with that line.</p>
    <p>The pool is simulated as if new sessions always use the account whose quota expires first. What is left at an account's reset expires unused; a time with no quota left on any counted account is empty.</p>
    <p>The current pace is the increase over the last 24 hours, nights and idle time included, and is assumed to continue steadily. Without enough history it is the average since the window started. The agents figure divides the last hour's rate by the running sessions and is shown only while sessions run on accounts of one plan.</p>
    <p>The 5-hour window is not converted into weekly points; it only says whether the counted accounts can take work right now. Accounts without a current reading are not counted, never as unused and never as full.</p>
  </div>
{/snippet}

{#if !query.data}
  {#if engines.length && (query.isPending || query.isError)}
    <Section id="pace" title="Quota pace">
      {#if query.isPending}
        <StateBlock state="loading" rows={3} />
      {:else}
        <StateBlock state="error" cause={query.error} message={String(loadFailure(query.error, "Could not load quota pace") ?? "Could not load quota pace")} onRetry={() => query.refetch()} />
      {/if}
    </Section>
  {/if}
{:else}
  {#if paceStale}
    <!-- The last result stays and the next refresh repairs it: polite and muted, as on the Overview (C1, C-8). -->
    <p class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-body-sm text-muted-foreground" role="status" data-testid="pace-stale">
      <InfoIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="info" />
      Could not load quota pace, showing the last result; it may be stale.
      <Button size="sm" variant="outline" class="ml-1" onclick={() => query.refetch()} disabled={query.isFetching}>Retry quota pace</Button>
    </p>
  {/if}
  {#each shown as p (p.engine)}
    {@const verdict = VERDICTS[p.verdict] ?? VERDICTS.unknown}
    {@const waste = wasteRows(p)}
    {@const aged = agedReadings(p)}
    {@const excluded = excludedRows(p)}
    {@const geometry = paceBandGeometry(p)}
    {@const chart = charts.data?.engines?.[p.engine] ?? null}
    <Section id={`pace-${p.engine}`} title={`${engineLabel(p.engine)} quota pace`}>
      {#snippet actions()}
        <span class="text-caption text-muted-foreground">Updated <Timestamp value={p.computed_at} live /></span>
        {#if stale}<Badge variant="warning">Stale</Badge>{/if}
        <Popover.Root>
          <Popover.Trigger class="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:w-11" aria-label="How this is calculated" data-testid="pace-method-toggle">
            <CircleHelp class="h-4 w-4" aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Content align="end" class="max-h-[70vh] w-[min(36rem,calc(100vw-2rem))] overflow-y-auto">{@render method(p)}</Popover.Content>
        </Popover.Root>
      {/snippet}
      <div class="space-y-4" data-testid="pace-panel">
        <!-- The answer first (how long the pool lasts) in every state, then the picture behind it. -->
        <div class="space-y-2">
          <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <Badge variant={verdict.variant}>{verdict.label}</Badge>
            {#if chart}
              <p class="max-w-prose text-body font-medium" data-testid="pace-summary">
                {#each chart.summary as part, i (i)}{#if "at" in part}<Timestamp value={part.at} absolute />{:else}{part.text}{/if}{/each}
              </p>
            {/if}
            {#if p.confidence === "low" && p.reasons.length}
              <InfoTip label={`Low confidence: ${engineLabel(p.engine)} quota pace`}>
                <Badge variant="outline">Low confidence</Badge>
                {#snippet content()}
                  <ul class="grid gap-1" data-testid="pace-confidence">{#each p.reasons as reason (reason)}<li>{REASON_WORDS[reason] ?? reason}</li>{/each}</ul>
                {/snippet}
              </InfoTip>
            {/if}
          </div>
          {#if (p.verdict === "hot" || p.verdict === "tight") && p.text.action}
            <!-- A dry forecast carries its action in the visible line, chart or not (D-17). -->
            <p class={cn("max-w-prose text-body-sm", p.verdict === "hot" ? "font-medium text-foreground" : "text-muted-foreground")} data-testid="pace-action">{p.text.action}</p>
          {/if}
          <!-- The server sends this line only when it advises spending a banked reset now or in a corridor:
               the panel's one call to action, so it stays visible and in warning tone (D-11). -->
          {#if p.banked?.line}
            <p class="max-w-prose text-body-sm" data-testid="pace-banked"><span class="font-medium text-warning">Banked reset:</span> {p.banked.line}</p>
          {/if}
        </div>

        <!-- The chart is always open (2026-12-16). -->
        <div data-testid="pace-forecast">
          {#if chart}
            {#if charts.isError}
              <p class="mb-2 text-body-sm text-muted-foreground" data-testid="pace-chart-stale">
                The chart could not be refreshed; it shows the last result.
                <Button size="sm" variant="outline" class="ml-1" onclick={() => retryChart(p.engine)} aria-disabled={charts.isFetching}>Retry chart</Button>
              </p>
            {/if}
            <PaceChart {chart} engineName={engineLabel(p.engine)} />
          {:else if charts.isPending}
            <!-- As tall as the loaded chart with its legend and key, so nothing jumps when it arrives. -->
            <div class="h-[22rem] animate-pulse rounded-md bg-muted" aria-hidden="true"></div>
          {:else if charts.isError}
            <p class="text-body-sm text-muted-foreground" data-testid="pace-chart-error">
              {chartFailure(charts.error)}
              <Button size="sm" variant="outline" class="ml-1" onclick={() => retryChart(p.engine)} aria-disabled={charts.isFetching}>Retry chart</Button>
            </p>
          {/if}
        </div>

        {#snippet paceTip()}
          <div class="grid max-w-sm gap-1.5" data-testid="pace-sentence-tip">
            {#if p.demand.per_hour !== null && basisText(p.demand.basis)}<p>{rateText(p.demand.per_hour)} points/h, {basisText(p.demand.basis)}.</p>{/if}
            {#if p.demand.recent_per_hour !== null}
              <p>Last 60 min: {rateText(p.demand.recent_per_hour)} points/h with {p.demand.active_sessions} running {p.demand.active_sessions === 1 ? "session" : "sessions"}{p.demand.per_agent_per_hour !== null ? `, about ${rateText(p.demand.per_agent_per_hour)} per agent` : ""}.</p>
            {/if}
            <p data-testid="pace-sentence">{p.text.sentence}</p>
          </div>
        {/snippet}
        {#snippet bandTip()}
          {#if p.band}
            <div class="grid max-w-sm gap-1">
              <p>{floorText(p.band)} uses what expires; {ceilingText(p.band).replace(/^U/, "u").replace(/^S/, "s")} never leaves the pool empty.</p>
              <p>Slower leaves quota unused at its reset, faster empties the pool before the next reset.</p>
            </div>
          {/if}
        {/snippet}
        {#snippet roomTip()}<p class="max-w-sm">{p.text.right_now}</p>{/snippet}

        <FigureRow label={`${engineLabel(p.engine)} pace figures`} testId="pace-facts">
          <Figure label="Pace now" value={p.demand.per_hour === null ? "—" : `${rateText(p.demand.per_hour)}/h`} tone={p.demand.per_hour === null ? "muted" : "default"} sub={p.demand.per_hour === null ? "Unavailable" : "points per hour"} tip={paceTip} tipLabel="About the current pace" testId="pace-now" />
          {#if p.band && geometry}
            <Figure label="Target" tip={bandTip} tipLabel="About the target pace" testId="pace-band" sub={`${bandRangeText(p.band)}`}>
              <!-- One scale in points per hour: the band uses everything without running dry; the tick is now. -->
              <span class="relative mt-1 block h-3 w-36" role="img" aria-label={bandLabel(p)}>
                <span class="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted"></span>
                <span class="absolute top-0 h-3 rounded-sm bg-primary/25 ring-1 ring-inset ring-primary/45" style="left: {geometry.floor}%; width: {Math.max(geometry.ceiling - geometry.floor, 0.75)}%"></span>
                {#if geometry.now !== null}
                  <span class="absolute -top-0.5 h-4 w-0.5 -translate-x-1/2 rounded-full bg-foreground" style="left: {geometry.now}%"></span>
                {/if}
              </span>
            </Figure>
          {/if}
          <Figure label="Expires unused" value={wasteTotalText(p)} testId="pace-waste">
            {#snippet extra()}
              {#if p.demand.per_hour !== null && waste.length}
                <dd class="max-w-64 text-caption text-muted-foreground">
                  <ul class="space-y-0.5">
                    {#each waste as row (`${row.account_id}-${row.at}`)}
                      <li><span class="font-medium tabular-nums text-foreground">{row.points}</span> {row.points === 1 ? "point" : "points"} on {row.label} at its reset <Timestamp value={row.at} /></li>
                    {/each}
                  </ul>
                </dd>
              {/if}
            {/snippet}
          </Figure>
          <Figure label="Pool empty" testId="pace-dry">
            {#if p.demand.per_hour === null}—{:else if p.dry.length}<Timestamp value={p.dry[0].from} />{:else}No{/if}
            {#snippet extra()}
              {#if p.dry.length > 0}
                <dd class="max-w-64 text-caption text-muted-foreground">
                  <ul class="space-y-0.5">
                    {#each p.dry as span (span.from)}
                      <li>Empty from <Timestamp value={span.from} absolute /> until <Timestamp value={span.until} absolute /></li>
                    {/each}
                  </ul>
                </dd>
              {/if}
            {/snippet}
          </Figure>
          <Figure label="Room now (5 h)" value={roomNowText(p)} tip={p.text.right_now ? roomTip : undefined} tipLabel="About room in the 5-hour window" testId="pace-room" />
        </FigureRow>

        {#if !chart && (aged.length || excluded.length)}
          <!-- Without a chart its legend is missing, so its notes are listed here. -->
          <dl class="grid gap-1 text-body-sm sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
            {#if aged.length}
              <dt class="text-muted-foreground">Older readings</dt>
              <dd data-testid="pace-aged">
                {#each aged as row, i (row.account_id)}{#if i > 0}{" · "}{/if}{row.label} {row.used}{#if row.observed_at}, <Timestamp value={row.observed_at} />{/if}{/each}
                <span class="text-muted-foreground">(a lower bound: usage only grows until a reset)</span>
              </dd>
            {/if}
            {#if excluded.length}
              <dt class="text-muted-foreground">Not counted</dt>
              <dd data-testid="pace-excluded">{#each excluded as row, i (row.account_id)}{#if i > 0}{" · "}{/if}{row.label}: {row.words}{/each}</dd>
            {/if}
          </dl>
        {/if}

        {#if p.assumes_expiring_first}
          <p class="text-body-sm text-muted-foreground" data-testid="pace-strategy-note">
            Assumes expiring-first; the {engineLabel(p.engine)} policy is {strategyText(p.strategy)}, so real losses are higher.
            <a class="text-primary underline-offset-2 hover:underline" href={policyHref(p.engine)}>Change the distribution policy</a>
          </p>
        {/if}
      </div>
    </Section>
  {/each}
{/if}
