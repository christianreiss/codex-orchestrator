<script lang="ts">
  /**
   * Quota pace on Accounts: per shown engine, how the pool's current burn rate fits the quota
   * left before each account resets. Every number and sentence comes from the server's pace
   * cache (`GET /admin/accounts/pace` and its chart, `GET /admin/accounts/pace/chart`); this view
   * only formats them. At a glance, in every state: the verdict with one server sentence saying how
   * long the pool lasts, the server's action for a dry forecast (Too hot, Tight) and three facts. The chart (each account and the pool average from 7 days
   * back to 7 days ahead, with every reset) sits behind "Show pace forecast" so the accounts table
   * leads the page (Direction A); a link to `#pace-<engine>` opens it. The rate band, the full server sentence, the
   * per-account lists and the method sit behind "Pace details". Caveats (low confidence, a policy
   * that is not expiring-first) stay visible beside the sentence, and so does the server's banked-reset
   * advice, which it sends only when one is worth spending now or in a corridor.
   */
  import { onMount, tick, untrack } from "svelte";
  import { page } from "$app/state";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { cn } from "#lib/utils/cn.ts";
  import { Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Badge } from "#lib/components/ui/badge/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { InfoIcon } from "#lib/verdict/tone-icons.ts";
  import * as Collapsible from "#lib/components/ui/collapsible/index.ts";
  import { paceChartQuery, paceQuery, type PaceVerdict } from "#lib/api/accounts.ts";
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

  // The forecast is folded until asked for; a link to this engine's pace (the Overview's) opens it.
  let forecastOpen = $state<Record<string, boolean>>({});
  function openForHash(): void {
    const match = /^#pace-([a-z]+)$/.exec(location.hash);
    if (match) forecastOpen = { ...forecastOpen, [match[1]]: true };
  }
  onMount(() => {
    openForHash();
    window.addEventListener("hashchange", openForHash);
    return () => window.removeEventListener("hashchange", openForHash);
  });

  /** The policy form follows the engine tab, so a link for another engine switches to its tab. */
  function policyHref(engine: Engine): string {
    if (engine === policyEngine) return "#account-policy";
    const params = new URLSearchParams(page.url.search);
    params.set("engine", engine);
    return `?${params.toString()}#account-policy`;
  }
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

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
    <Section id={`pace-${p.engine}`} title={`${engineLabel(p.engine)} quota pace`}>
      {#snippet actions()}
        <span class="text-caption text-muted-foreground">Updated <Timestamp value={p.computed_at} live /></span>
        {#if stale}<Badge variant="warning">Stale</Badge>{/if}
      {/snippet}
      {@const chart = charts.data?.engines?.[p.engine] ?? null}
      <div class="space-y-3" data-testid="pace-panel">
        {#snippet verdictRow()}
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
                  <ul class="grid gap-1">{#each p.reasons as reason (reason)}<li>{REASON_WORDS[reason] ?? reason}</li>{/each}</ul>
                {/snippet}
              </InfoTip>
            {/if}
          </div>
          {#if (p.verdict === "hot" || p.verdict === "tight") && p.text.action}
            <!-- A dry forecast carries its action in the visible line, chart or not (D-17). -->
            <p class={cn("max-w-prose text-body-sm", p.verdict === "hot" ? "font-medium text-foreground" : "text-muted-foreground")} data-testid="pace-action">{p.text.action}</p>
          {/if}
          <dl class="grid max-w-xl grid-cols-[repeat(auto-fit,minmax(min(6rem,100%),1fr))] gap-x-4 gap-y-1 text-body-sm" data-testid="pace-facts">
            <!-- Each fact a column whose label takes the slack, so the values share one baseline when a label wraps. -->
            <div class="flex min-w-0 flex-col">
              <dt class="flex-1 text-caption text-muted-foreground">Expires unused</dt>
              <dd class="font-medium tabular-nums">{wasteTotalText(p)}</dd>
            </div>
            <div class="flex min-w-0 flex-col">
              <dt class="flex-1 text-caption text-muted-foreground">Pool empty</dt>
              <dd class="font-medium">
                {#if p.demand.per_hour === null}—{:else if p.dry.length}<Timestamp value={p.dry[0].from} />{:else}No{/if}
              </dd>
            </div>
            <div class="flex min-w-0 flex-col">
              <dt class="flex-1 text-caption text-muted-foreground">Room now (5&nbsp;h)</dt>
              <dd class="font-medium tabular-nums">{roomNowText(p)}</dd>
            </div>
          </dl>
          <!-- The server sends this line only when it advises spending a banked reset now or in a corridor:
               the panel's one call to action, so it stays visible and in warning tone (D-11). -->
          {#if p.banked?.line}
            <p class="max-w-prose text-body-sm" data-testid="pace-banked"><span class="font-medium text-warning">Banked reset:</span> {p.banked.line}</p>
          {/if}
        {/snippet}
        <!-- The answer first (how long the pool lasts) in every state, then the picture behind it. -->
        {@render verdictRow()}
        <Collapsible.Root open={forecastOpen[p.engine] ?? false} onOpenChange={(open) => (forecastOpen = { ...forecastOpen, [p.engine]: open })}>
          <Collapsible.Trigger class="group -ml-2 flex min-h-9 pointer-coarse:min-h-11 items-center gap-1.5 rounded-md px-2 text-body-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" data-testid="pace-forecast-toggle">
            <ChevronRight class="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
            Show pace forecast
          </Collapsible.Trigger>
          <Collapsible.Content class="space-y-3 pb-2 pt-1">
            {#if chart}
              {#if charts.isError}
                <p class="text-body-sm text-muted-foreground" data-testid="pace-chart-stale">
                  The chart could not be refreshed; it shows the last result.
                  <Button size="sm" variant="outline" class="ml-1" onclick={() => retryChart(p.engine)} aria-disabled={charts.isFetching}>Retry chart</Button>
                </p>
              {/if}
              <PaceChart {chart} engineName={engineLabel(p.engine)} />
            {:else}
              {#if charts.isPending}
                <!-- As tall as the loaded chart with its legend and key, so nothing jumps when it arrives. -->
                <div class="h-[22rem] animate-pulse rounded-md bg-muted" aria-hidden="true"></div>
              {:else if charts.isError}
                <p class="text-body-sm text-muted-foreground" data-testid="pace-chart-error">
                  {chartFailure(charts.error)}
                  <Button size="sm" variant="outline" class="ml-1" onclick={() => retryChart(p.engine)} aria-disabled={charts.isFetching}>Retry chart</Button>
                </p>
              {/if}
            {/if}
          </Collapsible.Content>
        </Collapsible.Root>

        {#if p.assumes_expiring_first}
          <p class="text-body-sm text-muted-foreground" data-testid="pace-strategy-note">
            This assumes new sessions use the account whose quota expires first, but the {engineLabel(p.engine)} distribution policy is {strategyText(p.strategy)}. Real losses will be higher than shown.
            <a class="text-primary underline-offset-2 hover:underline" href={policyHref(p.engine)}>Change the distribution policy</a>
          </p>
        {/if}

        <Collapsible.Root>
          <Collapsible.Trigger class="group -ml-2 flex min-h-9 pointer-coarse:min-h-11 items-center gap-1.5 rounded-md px-2 text-body-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronRight class="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
            Pace details
          </Collapsible.Trigger>
          <Collapsible.Content class="space-y-3 pb-2 pt-1">
            {#if p.band && geometry}
              <!-- One scale in points per hour: the band uses everything without running dry; the tick is now. -->
              <div class="grid max-w-md gap-1" data-testid="pace-band">
                <div class="relative h-5 text-caption" aria-hidden="true">
                  {#if geometry.now !== null && p.demand.per_hour !== null}
                    <span
                      class={cn("absolute bottom-0 whitespace-nowrap font-medium text-foreground", geometry.now < 15 ? "" : geometry.now > 85 ? "-translate-x-full" : "-translate-x-1/2")}
                      style="left: {geometry.now}%"
                    >Now {rateText(p.demand.per_hour)}/h</span>
                  {/if}
                </div>
                <div class="relative h-3" role="img" aria-label={bandLabel(p)}>
                  <span class="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted"></span>
                  <span class="absolute top-0 h-3 rounded-sm bg-primary/25 ring-1 ring-inset ring-primary/45" style="left: {geometry.floor}%; width: {Math.max(geometry.ceiling - geometry.floor, 0.75)}%"></span>
                  {#if geometry.now !== null}
                    <span class="absolute -top-0.5 h-4 w-0.5 -translate-x-1/2 rounded-full bg-foreground" style="left: {geometry.now}%"></span>
                  {/if}
                </div>
                <p class="flex items-center gap-1.5 text-caption text-muted-foreground" aria-hidden="true">
                  <span class="inline-block h-2.5 w-4 shrink-0 rounded-sm bg-primary/25 ring-1 ring-inset ring-primary/45"></span>
                  Target pace {bandRangeText(p.band)}: slower leaves quota unused at its reset, faster empties the pool before the next reset
                </p>
              </div>
            {/if}
            <p class="max-w-prose text-body-sm" data-testid="pace-sentence">{p.text.sentence}</p>

            {#if p.confidence === "low" && p.reasons.length}
              <div class="text-body-sm text-muted-foreground" data-testid="pace-confidence">
                <p>Low confidence:</p>
                <ul class="list-disc space-y-0.5 pl-5">
                  {#each p.reasons as reason (reason)}<li>{REASON_WORDS[reason] ?? reason}</li>{/each}
                </ul>
              </div>
            {/if}

            <dl class="grid grid-cols-1 gap-x-6 gap-y-1 text-body-sm sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:gap-y-3" data-testid="pace-details">
              <dt class="font-medium">Current pace</dt>
              <dd class="mb-2 min-w-0 sm:mb-0">
                {#if p.demand.per_hour !== null}
                  <p>{rateText(p.demand.per_hour)} points/h{basisText(p.demand.basis) ? `, ${basisText(p.demand.basis)}` : ""}</p>
                  {#if p.demand.recent_per_hour !== null}
                    <p class="text-muted-foreground">
                      Last 60 min: {rateText(p.demand.recent_per_hour)} points/h with {p.demand.active_sessions} running {p.demand.active_sessions === 1 ? "session" : "sessions"}{p.demand.per_agent_per_hour !== null ? `, about ${rateText(p.demand.per_agent_per_hour)} per agent` : ""}
                    </p>
                  {/if}
                {:else}
                  <p class="text-muted-foreground">Unavailable</p>
                {/if}
              </dd>

              <dt class="font-medium">To use what expires</dt>
              <dd class="mb-2 min-w-0 sm:mb-0">{#if p.band}{floorText(p.band)}{:else}<span class="text-muted-foreground">Unavailable</span>{/if}</dd>

              <dt class="font-medium">Before the pool is empty</dt>
              <dd class="mb-2 min-w-0 sm:mb-0">
                {#if p.band}<p>{ceilingText(p.band)}</p>{:else}<p class="text-muted-foreground">Unavailable</p>{/if}
                {#if p.dry.length}
                  <ul class="mt-0.5 space-y-0.5" data-testid="pace-dry">
                    {#each p.dry as span (span.from)}
                      <li>Empty from <Timestamp value={span.from} absolute /> until <Timestamp value={span.until} absolute /></li>
                    {/each}
                  </ul>
                {/if}
              </dd>

              <dt class="font-medium">Expires unused</dt>
              <dd class="mb-2 min-w-0 sm:mb-0" data-testid="pace-waste">
                {#if p.demand.per_hour === null}
                  <span class="text-muted-foreground">Unavailable</span>
                {:else if waste.length}
                  <ul class="space-y-0.5">
                    {#each waste as row (`${row.account_id}-${row.at}`)}
                      <li><span class="font-medium tabular-nums">{row.points} points</span> on {row.label} at its reset <Timestamp value={row.at} /></li>
                    {/each}
                  </ul>
                {:else}
                  Nothing at the current pace
                {/if}
              </dd>

              <dt class="font-medium">Right now (5 h)</dt>
              <dd class="mb-2 min-w-0 sm:mb-0">{p.text.right_now}</dd>

              {#if aged.length}
                <dt class="font-medium">Older readings</dt>
                <dd class="mb-2 min-w-0 sm:mb-0" data-testid="pace-aged">
                  <ul class="space-y-0.5">
                    {#each aged as row (row.account_id)}
                      <li>{row.label} {row.used}{#if row.observed_at}, reported <Timestamp value={row.observed_at} />{/if}</li>
                    {/each}
                  </ul>
                  <p class="text-muted-foreground">Counted as a lower bound: usage only grows until a reset.</p>
                </dd>
              {/if}

              {#if excluded.length}
                <dt class="font-medium">Not counted</dt>
                <dd class="mb-2 min-w-0 sm:mb-0" data-testid="pace-excluded">
                  <ul class="space-y-0.5">
                    {#each excluded as row (row.account_id)}<li>{row.label}: {row.words}</li>{/each}
                  </ul>
                </dd>
              {/if}
            </dl>

            <Collapsible.Root>
              <Collapsible.Trigger class="group -ml-2 flex min-h-9 pointer-coarse:min-h-11 items-center gap-1.5 rounded-md px-2 text-body-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
                <ChevronRight class="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
                How this is calculated
              </Collapsible.Trigger>
              <Collapsible.Content class="max-w-prose space-y-2 pb-2 text-body-sm text-muted-foreground">
                <p>The chart shows each account's weekly usage (Grok: its reported period) from 7 days back to 7 days ahead. Left of now it is measured from the stored readings; right of now it is the forecast below, at the current pace. The thick line is the average of the counted accounts. At a reset an account's line drops to 0; its mark names the level reached and the points below the target that expire there.</p>
                <p>The band runs from the lowest pool rate that lets nothing expire to the highest that never leaves the pool empty; the tick is the current pace on the same scale.</p>
                <p>Points are percentage points of each account's weekly window (Codex, Claude and Kimi; Grok: its reported period), added up without weighting, so an account on a bigger plan counts the same as a smaller one.</p>
                <p>Linear pace is a straight line from 0 at the start of an account's window to the target of {p.target_percent} %, the routing ceiling, at its reset. Ahead and behind compare the account with that line.</p>
                <p>The pool is simulated as if new sessions always use the account whose quota expires first. What is left at an account's reset expires unused; a time with no quota left on any counted account is empty.</p>
                <p>The current pace is the increase over the last 24 hours, nights and idle time included, and is assumed to continue steadily. Without enough history it is the average since the window started. The agents figure divides the last hour's rate by the running sessions and is shown only while sessions run on accounts of one plan.</p>
                <p>The 5-hour window is not converted into weekly points; it only says whether the counted accounts can take work right now. Accounts without a current reading are not counted, never as unused and never as full.</p>
              </Collapsible.Content>
            </Collapsible.Root>
          </Collapsible.Content>
        </Collapsible.Root>
      </div>
    </Section>
  {/each}
{/if}
