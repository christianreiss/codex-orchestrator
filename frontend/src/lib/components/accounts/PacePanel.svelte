<script lang="ts">
  /**
   * Quota pace of one engine: whether the quota left lasts until the accounts reset. The server's
   * verdict in one sentence with what to do about it, the chart, then the figures behind it. Every
   * number is the server's (`GET /admin/accounts/pace` and its chart), in percent of an account's week;
   * the method sits behind the info mark.
   */
  import { tick, untrack, type Snippet } from "svelte";
  import Info from "@lucide/svelte/icons/info";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatRange } from "#lib/utils/format.ts";
  import { Section, StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { InfoIcon, WarningIcon } from "#lib/verdict/tone-icons.ts";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { paceChartQuery, paceQuery, type PaceVerdict } from "#lib/api/accounts.ts";
  import PaceChart from "./PaceChart.svelte";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { loadFailure } from "#lib/api/access-denied.ts";
  import {
    VERDICTS, REASON_WORDS, agedReadings, bandLabel, bandRangeText, basisText, ceilingText, excludedRows, floorText, inPercent, inText,
    paceBandGeometry, paceEngines, perHour, rateText, roomNowText, strategyText, verdictAnnouncement, wasteRows, wasteTotalText,
  } from "./pace";

  /** `order`: the ids of the engine's accounts as the list above shows them. */
  let { engine, order }: { engine: Engine; order: readonly number[] } = $props();

  const query = paceQuery();
  const charts = paceChartQuery();
  const p = $derived(paceEngines(query.data, [engine])[0] ?? null);
  const chart = $derived(charts.data?.engines?.[engine] ?? null);
  const name = $derived(engineLabel(engine));
  const verdict = $derived(p ? (VERDICTS[p.verdict] ?? VERDICTS.unknown) : VERDICTS.unknown);
  const geometry = $derived(p ? paceBandGeometry(p) : null);
  const waste = $derived(p && p.demand.per_hour !== null ? wasteRows(p) : []);
  const aged = $derived(p && !chart ? agedReadings(p) : []);
  const excluded = $derived(p && !chart ? excludedRows(p) : []);
  // A failed refresh leaves the last result on screen, marked stale. The pace names its own failure
  // above the panel; the chart has its own note and "Retry chart".
  const paceStale = $derived(query.isError && Boolean(query.data));
  const stale = $derived(paceStale || (charts.isError && Boolean(charts.data)));

  // A polite announcement only when a verdict changes, never on the first load or a quiet refresh.
  let announced: Map<string, PaceVerdict> | null = null;
  let announcement = $state("");
  $effect(() => {
    const list = p ? [p] : [];
    if (!query.data) return;
    untrack(() => {
      const text = verdictAnnouncement(announced, list, engineLabel);
      if (text) announcement = text;
      announced = new Map([...(announced ?? []), ...list.map((entry) => [entry.engine, entry.verdict] as const)]);
    });
  });

  /**
   * Retry the chart (ignored while a fetch runs: the button stays focusable, aria-disabled). After a
   * successful retry the button is gone, so the focus moves onto the chart.
   */
  async function retryChart() {
    if (charts.isFetching) return;
    const result = await charts.refetch();
    if (result.isError) return;
    await tick();
    document.querySelector<HTMLElement>(`#pace-${engine} [role="slider"]`)?.focus();
  }

  function chartFailure(error: unknown): string {
    const failure = loadFailure(error, "Could not load the quota chart");
    return typeof failure === "string" ? `${failure.replace(/\.$/, "")}.` : "Could not load the quota chart: no access.";
  }
</script>

<p class="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

<!-- A span is counted as in the server's own words ("in 5 d 21 h"), here and on the Overview; the exact time is the title. -->
{#snippet when(at: string)}{#if p}<time datetime={at} title={formatDateTime(at)}>{inText(at, p.computed_at)}</time>{/if}{/snippet}

{#snippet cell(label: string, testId: string, body: Snippet, tip?: Snippet)}
  <!-- With a tip the whole cell answers, so the label keeps its height on touch as well. -->
  <div class="relative min-w-0" data-testid={testId}>
    <dt class="flex min-h-5 items-center text-caption text-muted-foreground">
      {#if tip}<InfoTip class="min-h-0 underline decoration-muted-foreground/50 decoration-dotted underline-offset-[0.2em] after:absolute after:inset-0 hover:text-foreground">{label}{#snippet content()}<div class="grid max-w-sm gap-1.5 text-body-sm">{@render tip()}</div>{/snippet}</InfoTip>{:else}{label}{/if}
    </dt>
    <dd class="text-body tabular-nums">{@render body()}</dd>
  </div>
{/snippet}

{#if !query.data}
  {#if query.isPending || query.isError}
    <Section id="pace" title="Quota pace">
      {#if query.isPending}
        <StateBlock state="loading" rows={3} />
      {:else}
        <StateBlock state="error" cause={query.error} message={String(loadFailure(query.error, "Could not load quota pace") ?? "Could not load quota pace")} onRetry={() => query.refetch()} />
      {/if}
    </Section>
  {/if}
{:else if p}
  <Section id={`pace-${engine}`} title="Quota pace">
    {#snippet actions()}
      <span class="flex items-center gap-1 text-body-sm text-muted-foreground">
        {#if stale}Stale{" · "}{/if}<span>Updated <Timestamp value={p.computed_at} compact live /></span>
        <Popover.Root>
          <Popover.Trigger class="-mr-2 inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="How this is calculated" data-testid="pace-method-toggle">
            <Info class="h-4 w-4" aria-hidden="true" />
          </Popover.Trigger>
          <Popover.Content align="end" class="w-[min(28rem,calc(100vw-2rem))]">
            <div class="space-y-2 text-body-sm text-muted-foreground">
              <p class="text-h3 text-foreground">How this is calculated</p>
              <p>Each line is an account's weekly usage (Grok: its reported period): solid as measured, dashed as forecast at the current pace. The dark line is the average of the counted accounts. At a reset a line drops to 0.</p>
              <p>100% is one account's week. The percentages of several accounts add up, so they can pass 100%; a bigger plan counts the same as a smaller one.</p>
              <p>The forecast lets new sessions always use the account whose quota expires first. What is left at a reset goes unused.</p>
              <p>The target runs from the lowest rate that lets nothing expire to the highest that never fills every account. Linear pace is a straight line from 0 to {p.target_percent}% at the reset.</p>
              <p>The current pace is measured over the last days, nights and idle time included. An account without a current reading is not counted, never as unused and never as full.</p>
            </div>
          </Popover.Content>
        </Popover.Root>
      </span>
    {/snippet}

    <div class="space-y-5" data-testid="pace-panel">
      <div class="max-w-prose space-y-1">
        {#if paceStale}
          <!-- The last result stays and the next refresh repairs it: polite and muted (C1). -->
          <p class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-body-sm text-muted-foreground" role="status" data-testid="pace-stale">
            <InfoIcon class="h-4 w-4 shrink-0" aria-hidden="true" data-glyph="info" />
            Could not load quota pace, showing the last result; it may be stale.
            <Button size="sm" variant="outline" class="ml-1" onclick={() => query.refetch()} disabled={query.isFetching}>Retry quota pace</Button>
          </p>
        {/if}
        <p class="text-body">
          <span class={cn("inline-flex items-center gap-1.5 font-semibold", p.verdict === "hot" && "text-warning")} data-testid="pace-verdict" data-verdict={p.verdict}>{#if p.verdict === "hot"}<WarningIcon class="h-4 w-4 shrink-0" aria-hidden="true" />{/if}{verdict.label}</span>{#if chart}{" · "}<span data-testid="pace-summary">{#each chart.summary as part, i (i)}{#if "at" in part}<Timestamp value={part.at} absolute />{:else}{part.text}{/if}{/each}</span>{/if}
          {#if p.confidence === "low" && p.reasons.length}
            <InfoTip label={`Low confidence: ${name} quota pace`} class="min-h-0 text-muted-foreground underline decoration-muted-foreground/50 decoration-dotted underline-offset-[0.2em]">
              Low confidence
              {#snippet content()}<ul class="grid gap-1 text-body-sm" data-testid="pace-confidence">{#each p.reasons as reason (reason)}<li>{REASON_WORDS[reason] ?? reason}</li>{/each}</ul>{/snippet}
            </InfoTip>
          {/if}
        </p>
        {#if (p.verdict === "hot" || p.verdict === "tight") && p.text.action}
          <!-- A dry forecast says what to do about it, chart or not (D-17). -->
          <p class={cn("text-body-sm", p.verdict !== "hot" && "text-muted-foreground")} data-testid="pace-action">{inPercent(p.text.action)}</p>
        {/if}
        <!-- Sent only when the server advises spending a banked reset: the panel's one call to action (D-11). -->
        {#if p.banked?.line}<p class="text-body-sm" data-testid="pace-banked"><span class="font-medium text-warning">Banked reset:</span> {p.banked.line}</p>{/if}
      </div>

      <div data-testid="pace-forecast">
        {#if chart}
          {#if charts.isError}
            <p class="mb-2 text-body-sm text-muted-foreground" data-testid="pace-chart-stale">
              The chart could not be refreshed; it shows the last result.
              <Button size="sm" variant="outline" class="ml-1" onclick={retryChart} aria-disabled={charts.isFetching}>Retry chart</Button>
            </p>
          {/if}
          <PaceChart {chart} {order} engineName={name} />
        {:else if charts.isPending}
          <!-- As tall as the loaded chart with its legend, so nothing jumps when it arrives. -->
          <div role="status" aria-label="Loading the chart"><Skeleton class="h-[21rem] w-full rounded-lg" /></div>
        {:else if charts.isError}
          <p class="text-body-sm text-muted-foreground" data-testid="pace-chart-error">
            {chartFailure(charts.error)}
            <Button size="sm" variant="outline" class="ml-1" onclick={retryChart} aria-disabled={charts.isFetching}>Retry chart</Button>
          </p>
        {/if}
      </div>

      {#snippet paceTip()}
        <div class="grid gap-1.5" data-testid="pace-sentence-tip">
          {#if p.demand.per_hour !== null && basisText(p.demand.basis)}<p>{perHour(p.demand.per_hour)}, {basisText(p.demand.basis)}.</p>{/if}
          {#if p.demand.recent_per_hour !== null}
            <p>Last 60 min: {perHour(p.demand.recent_per_hour)} with {p.demand.active_sessions} running {p.demand.active_sessions === 1 ? "session" : "sessions"}{p.demand.per_agent_per_hour !== null ? `, about ${rateText(p.demand.per_agent_per_hour)}% per agent` : ""}.</p>
          {/if}
          <!-- Known, the figures say it all; unknown, only the server says why. -->
          {#if p.verdict === "unknown"}<p data-testid="pace-sentence">{p.text.sentence}</p>{/if}
        </div>
      {/snippet}
      {#snippet bandTip()}
        {#if p.band}
          <p>{floorText(p.band)}: nothing goes unused.</p>
          <p>{ceilingText(p.band)}: there is always room.</p>
        {/if}
      {/snippet}
      {#snippet roomTip()}<p>{p.text.right_now}</p>{/snippet}

      {#snippet paceNow()}{#if p.demand.per_hour === null}<span class="text-muted-foreground">Unavailable</span>{:else}<span class="font-medium">{perHour(p.demand.per_hour)}</span>{/if}{/snippet}
      {#snippet band()}
        {#if p.band && geometry}
          <span class="font-medium">{bandRangeText(p.band)}</span>
          <!-- One scale in percent per hour: the filled part is the target, the tick is the pace now. -->
          <span class="relative mt-1.5 block h-1.5 max-w-40 rounded-full bg-muted-foreground/15" role="img" aria-label={bandLabel(p)}>
            <span class="absolute inset-y-0 rounded-full bg-primary" style="left: {geometry.floor}%; width: {Math.max(geometry.ceiling - geometry.floor, 0.75)}%"></span>
            {#if geometry.now !== null}<span class="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-1 ring-background" style="left: {geometry.now}%"></span>{/if}
          </span>
        {/if}
      {/snippet}
      {#snippet expires()}
        <span class={cn("font-medium", p.demand.per_hour === null && "text-muted-foreground")}>{wasteTotalText(p)}</span>
        {#if waste.length}
          <ul class="mt-0.5 space-y-0.5 text-caption text-muted-foreground">
            {#each waste as row (`${row.account_id}-${row.at}`)}<li>{row.points}% on {row.label} {@render when(row.at)}</li>{/each}
          </ul>
        {/if}
      {/snippet}
      {#snippet full()}
        <span class={cn("font-medium", p.demand.per_hour === null && "text-muted-foreground")}>{#if p.demand.per_hour === null}—{:else if p.dry.length}{@render when(p.dry[0].from)}{:else}No{/if}</span>
        {#if p.dry.length}
          <ul class="mt-0.5 space-y-0.5 text-caption text-muted-foreground">
            {#each p.dry as gap (gap.from)}<li>{formatRange(gap.from, gap.until)}</li>{/each}
          </ul>
        {/if}
      {/snippet}
      {#snippet room()}<span class="font-medium">{roomNowText(p)}</span>{/snippet}

      <dl class="grid grid-cols-[repeat(auto-fit,minmax(min(9.5rem,100%),1fr))] gap-x-6 gap-y-4 border-t pt-4" aria-label={`${name} pace figures`} data-testid="pace-facts">
        {@render cell("Pace now", "pace-now", paceNow, paceTip)}
        {#if p.band && geometry}{@render cell("Target", "pace-band", band, bandTip)}{/if}
        {@render cell("Expires unused", "pace-waste", expires)}
        {@render cell(p.accounts.length === 1 ? "Account full" : "All accounts full", "pace-dry", full)}
        {@render cell("Room in the 5-hour window", "pace-room", room, p.text.right_now ? roomTip : undefined)}
      </dl>

      {#if aged.length || excluded.length}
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
          The forecast assumes Expiring first; {name} uses {strategyText(p.strategy)}, so real losses are higher.
          <a class="link" href="#account-policy">Change how work is shared</a>
        </p>
      {/if}
    </div>
  </Section>
{/if}
