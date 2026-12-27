<script lang="ts">
  /**
   * The quota pace chart: each account's usage from 7 days back to 7 days ahead and the pool's average
   * in ink. Solid is measured, dashed the server's forecast; the marks above the plot are the resets,
   * amber the time every account is full. Pointer, finger or arrow keys read every line at one instant;
   * the legend picks one line out, in the order of the accounts above (`order`). The server sends every
   * point (`GET /admin/accounts/pace/chart`); this view only scales them (`pace-chart.ts`).
   */
  import { MoreOptions, Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import type { PaceChart } from "#lib/api/accounts.ts";
  import { accountSeriesColor } from "#lib/constants/graph-palette.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { EXCLUSION_WORDS } from "./pace";
  import {
    HEADER, PERCENT_TICKS, chartFrame, chartHasLines, chartHasUnobserved, currentValue, dayStep, dayTicks, drySpans, headerWords, inListOrder, labelSpan, linePaths, readout, resetMarks, resetRows,
  } from "./pace-chart";

  let { chart: sent, engineName, order }: { chart: PaceChart; engineName: string; order: readonly number[] } = $props();
  const chart = $derived(inListOrder(sent, order));

  let width = $state(0);
  const drawable = $derived(chartHasLines(chart));
  const frame = $derived(chartFrame(chart, width || 720));
  const ticks = $derived(dayTicks(frame.from, frame.until, dayStep(frame)));
  const marks = $derived(resetMarks(chart, frame));
  const words = $derived(headerWords(chart, frame, marks));
  const spans = $derived(drySpans(chart, frame));
  const plotRight = $derived(frame.left + frame.plotWidth);
  const plotBottom = $derived(frame.top + frame.plotHeight);
  const nowX = $derived(frame.x(frame.now));
  /** Without a usage rate the server draws no forecast. */
  const forecasting = $derived(chart.demand_per_hour !== null);
  const rows = $derived(resetRows(chart));
  const dayFormat = $derived(new Intl.DateTimeFormat(undefined, frame.compact ? { weekday: "short" } : { weekday: "short", day: "numeric" }));
  const WORD = { now: "fill-foreground font-medium", empty: "fill-warning-muted-foreground font-medium", loss: "fill-foreground", side: "fill-muted-foreground" } as const;

  const counted = $derived(chart.accounts.filter((account) => account.counted));
  const pooled = $derived(counted.length > 1);
  const allFull = $derived(pooled ? "All accounts full" : "Account full");
  const averageNow = $derived((chart.average.forecast[0] ?? chart.average.measured.at(-1))?.used ?? null);

  // One line can be picked out: the pointer on a legend entry shows it, a click keeps it.
  let pointed = $state<string | null>(null);
  let kept = $state<string | null>(null);
  const picked = $derived(pointed ?? kept);
  const dim = (key: string) => cn("transition-opacity duration-operator", picked !== null && picked !== key && "opacity-15");

  // The readout: one instant, every line's value there.
  let at = $state<number | null>(null);
  /** Shown while the chart has keyboard focus: how to move the readout. */
  let keyboardHint = $state(false);
  const shown = $derived(at === null ? null : readout(chart, at));
  const STEP = 3 * 3_600_000;
  /** A mouse leaving the plot clears the readout; a tap keeps it until the next tap or blur. */
  function leave(event: PointerEvent) {
    if (event.pointerType === "mouse") at = null;
  }
  function point(event: PointerEvent) {
    // The hit rect starts at the plot's left edge; timeAt takes a position in the whole SVG.
    const box = (event.currentTarget as SVGElement).getBoundingClientRect();
    at = Math.round(frame.timeAt(event.clientX - box.left + frame.left) / 900_000) * 900_000;
  }
  function key(event: KeyboardEvent) {
    const start = at ?? frame.now;
    const next =
      event.key === "ArrowRight" || event.key === "ArrowUp" ? start + STEP
      : event.key === "ArrowLeft" || event.key === "ArrowDown" ? start - STEP
      : event.key === "Home" ? frame.from
      : event.key === "End" ? frame.until
      : event.key === "Escape" ? null
      : undefined;
    if (next === undefined) return;
    event.preventDefault();
    at = next === null ? null : Math.min(frame.until, Math.max(frame.from, next));
  }
  const pct = (value: number | null) => (value === null ? "—" : `${Math.round(value)}%`);
  const readoutText = $derived(
    shown
      ? `${formatDateTime(shown.at)}${shown.forecast ? ", forecast" : ""}${shown.empty ? `, ${allFull.toLowerCase()}` : ""}: ${shown.rows.map((row) => `${row.label} ${pct(row.value)}`).join(", ")}${shown.resets.length ? `. Reset: ${shown.resets.map((reset) => reset.text).join(", ")}` : ""}`
      : "",
  );
  const TIP = 208;
  const tipX = $derived.by(() => {
    if (!shown) return 0;
    const x = frame.x(shown.at);
    return x + 14 + TIP <= frame.width ? x + 14 : Math.max(0, x - 14 - TIP);
  });

  const description = $derived.by(() => {
    const parts = [`${engineName} quota usage per account from ${formatDateTime(frame.from)} to ${formatDateTime(frame.until)}; left of now ${chart.history ? "measured" : "the newest reading"}, ${forecasting ? "right of now forecast at the current pace" : "no forecast without a usage rate"}.`];
    for (const account of chart.accounts) {
      const next = account.resets.find((reset) => reset.when === "future");
      parts.push(
        account.counted
          ? `${account.label}: ${pct(currentValue(account))} now${next ? `, resets ${formatDateTime(next.at)}${next.used_percent !== null ? ` at about ${Math.round(next.used_percent)}%` : ""}` : ""}.`
          : `${account.label}: not counted (${account.excluded_reason ? EXCLUSION_WORDS[account.excluded_reason] : "no reading"}).`,
      );
    }
    if (pooled && averageNow !== null) parts.push(`Average ${pct(averageNow)} now.`);
    for (const span of chart.dry) parts.push(`${allFull} from ${formatDateTime(span.from)} to ${formatDateTime(span.until)}.`);
    return parts.join(" ");
  });

  /** Why an account is not counted, or how its line is to be read. */
  function note(account: PaceChart["accounts"][number]): string {
    if (!account.counted) return `not counted: ${account.excluded_reason ? EXCLUSION_WORDS[account.excluded_reason] : "no reading"}`;
    if (account.freshness === "assumed_reset") return "reset passed, not read since: assumed 0%";
    if (account.freshness === "aged") return "last reading is older";
    return "";
  }
  /** Only what the picture cannot say by itself. */
  const keyText = $derived([
    chartHasUnobserved(chart) ? "Dotted: no reading in between." : "",
    forecasting ? "" : "No forecast without a usage rate.",
    chart.history ? "" : `${engineName} keeps only the newest reading, so there is no measured history.`,
  ].filter(Boolean).join(" "));

  /** The reset table's scroll box: a tab stop only while it is wider than its box. */
  let tableBox = $state<HTMLElement | null>(null);
  let tableWidth = $state(0);
  const tableOverflows = $derived(Boolean(tableBox && tableWidth > 0 && tableBox.scrollWidth > tableWidth + 1));
</script>

{#snippet legend(key: string, name: string, value: string, color: string | null, extra = "")}
  <li>
    <button type="button" class={cn("-mx-1.5 inline-flex items-center gap-2 rounded-md px-1.5 py-1 text-left outline-hidden transition-[background-color,opacity] duration-operator hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring", kept === key && "bg-secondary", picked !== null && picked !== key && "opacity-60")}
      aria-pressed={kept === key} title={kept === key ? "Show every line again" : `Pick out ${name}`}
      onpointerenter={(event) => { if (event.pointerType === "mouse") pointed = key; }} onpointerleave={() => (pointed = null)} onclick={() => { pointed = null; kept = kept === key ? null : key; }}>
      <span class={cn("h-0.5 w-4 shrink-0 rounded-full", color === null && "bg-foreground")} style={color ? `background-color: ${color}` : undefined} aria-hidden="true"></span>
      <span class="[overflow-wrap:anywhere]">{name}</span>
      {#if value || extra}<span class="tabular-nums text-muted-foreground">{[value, extra].filter(Boolean).join(" · ")}</span>{/if}
    </button>
  </li>
{/snippet}

<div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3" data-testid="pace-chart">
  <div class="relative min-w-0" bind:clientWidth={width}>
    {#if !drawable}
      <p class="text-body-sm text-muted-foreground" data-testid="pace-chart-empty">No usage to draw yet: no account has a reading.</p>
    {:else if width > 0}
      <!-- One time slider for keyboards and screen readers: arrow keys move the readout. -->
      <p class="sr-only" id={`pace-chart-desc-${chart.engine}`}>{description}</p>
      <div
        class="rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background"
        role="slider"
        tabindex="0"
        aria-label={`${engineName} quota chart: time`}
        aria-describedby={`pace-chart-desc-${chart.engine}`}
        aria-valuemin={frame.from}
        aria-valuemax={frame.until}
        aria-valuenow={at ?? frame.now}
        aria-valuetext={shown ? readoutText : `Now, ${formatDateTime(frame.now)}. Arrow keys move 3 hours, Home and End go to the ends.`}
        onkeydown={key}
        onfocus={(event) => (keyboardHint = (event.currentTarget as HTMLElement).matches(":focus-visible"))}
        onblur={() => ((at = null), (keyboardHint = false))}
      >
        <svg width={frame.width} height={frame.height} viewBox={`0 0 ${frame.width} ${frame.height}`} class="block select-none text-caption" aria-hidden="true" data-testid="pace-chart-plot">
          {#each spans as span (span.from)}
            <rect x={span.x} y={frame.top} width={span.width} height={frame.plotHeight} class="fill-warning-muted" />
            <line x1={span.x} x2={span.x + span.width} y1={frame.top} y2={frame.top} class="stroke-warning" stroke-width="3" />
          {/each}

          {#each PERCENT_TICKS as tick (tick)}
            <line x1={frame.left} x2={plotRight} y1={frame.y(tick)} y2={frame.y(tick)} class="stroke-border" stroke-width="1" />
            <text x={frame.left - 8} y={frame.y(tick) + 4} text-anchor="end" class="fill-muted-foreground tabular-nums">{tick}%</text>
          {/each}
          {#if chart.target_percent < 100}
            <line x1={frame.left} x2={plotRight} y1={frame.y(chart.target_percent)} y2={frame.y(chart.target_percent)} class="stroke-muted-foreground" stroke-width="1" stroke-dasharray="1 4" />
            <text x={plotRight} y={frame.y(chart.target_percent) + 13} text-anchor="end" class="fill-muted-foreground stroke-background" stroke-width="4" stroke-linejoin="round" paint-order="stroke">Target {chart.target_percent}%</text>
          {/if}
          {#each ticks as tick (tick)}
            <text x={frame.x(tick)} y={plotBottom + 18} text-anchor="middle" class="fill-muted-foreground">{dayFormat.format(tick)}</text>
          {/each}

          <!-- The header: what is measured and what is forecast, then the resets. -->
          {#each words as word (`${word.key} ${word.x}`)}
            <text x={word.x} y={HEADER.now} text-anchor={word.anchor} class={WORD[word.key]} data-word={word.key}>{word.text}</text>
          {/each}
          {#each marks as mark (`${mark.account_id}-${mark.at}`)}
            <g class={dim(String(mark.account_id))} data-mark={mark.when}>
              <path d={`M${mark.x - 4} ${HEADER.resets - 7} h8 l-4 6 z`} fill={accountSeriesColor(mark.slot)} />
              {#if mark.label}<text x={mark.label === "after" ? labelSpan(mark, "after")[0] : labelSpan(mark, "before")[1]} y={HEADER.resets} text-anchor={mark.label === "after" ? "start" : "end"} class={mark.when === "future" ? "fill-foreground" : "fill-muted-foreground"} data-mark-label>{mark.name}</text>{/if}
            </g>
          {/each}

          <!-- Account lines: measured solid (dotted where nothing was read), forecast dashed and thinner. -->
          {#each chart.accounts as account (account.account_id)}
            {@const color = accountSeriesColor(account.slot)}
            <g class={dim(String(account.account_id))}>
              {#each linePaths(account.measured, frame) as part, i (i)}
                <path d={part.d} fill="none" stroke={color} stroke-width={account.counted ? 1.75 : 1.25} stroke-linejoin="round" stroke-linecap="round" stroke-dasharray={part.unobserved ? "1 4" : undefined} />
              {/each}
              {#if account.measured.length && !chart.history}
                <circle cx={frame.x(Date.parse(account.measured[0].at))} cy={frame.y(account.measured[0].used)} r="4" fill={color} class="stroke-background" stroke-width="2" />
              {/if}
              {#each linePaths(account.forecast, frame) as part, i (i)}
                <path d={part.d} fill="none" stroke={color} stroke-width="1.25" stroke-linejoin="round" stroke-dasharray="2 4" />
              {/each}
            </g>
          {/each}
          {#if pooled}
            <g class={dim("average")}>
              {#each [chart.average.measured, chart.average.forecast] as line, i (i)}
                {#each linePaths(line, frame) as part, j (j)}
                  <path d={part.d} fill="none" class="stroke-background" stroke-width="5" stroke-linejoin="round" />
                  <path d={part.d} fill="none" class="stroke-foreground" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray={i === 1 ? "6 5" : undefined} />
                {/each}
              {/each}
            </g>
          {/if}

          <line x1={nowX} x2={nowX} y1={HEADER.now + 5} y2={plotBottom} class="stroke-foreground" stroke-width="1" data-testid="pace-chart-now" />

          {#if shown}
            {@const x = frame.x(shown.at)}
            <line x1={x} x2={x} y1={frame.top} y2={plotBottom} class="stroke-foreground/40" stroke-width="1" />
            {#each shown.rows as row (row.key)}
              {#if row.value !== null}<circle cx={x} cy={frame.y(row.value)} r="4" class={cn("stroke-background", row.slot === null && "fill-foreground", dim(row.key))} fill={row.slot === null ? undefined : accountSeriesColor(row.slot)} stroke-width="2" />{/if}
            {/each}
          {/if}
          <rect x={frame.left} y={frame.top} width={frame.plotWidth} height={frame.plotHeight} fill="transparent" onpointermove={point} onpointerdown={point} onpointerleave={leave} role="presentation" />
        </svg>
        {#if shown}
          <!-- On a phone the readout docks under the plot instead of covering the lines it reports. -->
          <div
            class={cn("pointer-events-none rounded-lg bg-popover px-3 py-2.5 text-body-sm text-popover-foreground", frame.compact ? "mt-1 border" : "absolute z-10 w-52 shadow-pop")}
            style={frame.compact ? undefined : `left: ${tipX}px; top: ${frame.top + 8}px`}
            data-testid="pace-chart-tip"
          >
            <p class="font-medium"><Timestamp value={shown.at} absolute /></p>
            {#if shown.forecast || shown.empty}<p class="text-muted-foreground">{shown.forecast ? "Forecast" : ""}{shown.forecast && shown.empty ? " · " : ""}{#if shown.empty}<span class="font-medium text-warning">{allFull}</span>{/if}</p>{/if}
            <ul class="mt-1.5 grid gap-1">
              {#each shown.rows as row (row.key)}
                <li class="flex items-center gap-2">
                  <span class={cn("h-0.5 w-3 shrink-0 rounded-full", row.slot === null && "bg-foreground")} style={row.slot === null ? undefined : `background-color: ${accountSeriesColor(row.slot)}`}></span>
                  <span class="min-w-0 flex-1 truncate">{row.label}</span>
                  <span class="font-semibold tabular-nums">{pct(row.value)}</span>
                </li>
              {/each}
            </ul>
            {#each shown.resets as reset (reset.text)}<p class="mt-1.5 text-caption text-muted-foreground">Reset: {reset.text}</p>{/each}
          </div>
        {/if}
      </div>
    {:else}
      <div class="h-64" aria-hidden="true"></div>
    {/if}
  </div>

  {#if drawable}
    <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-1 text-body-sm">
      <ul class="grid min-w-0 flex-1 grid-cols-[repeat(auto-fit,minmax(min(8rem,100%),1fr))] gap-x-5 sm:flex sm:flex-wrap sm:gap-y-0.5" data-testid="pace-chart-legend" aria-label="Lines">
        {#if pooled}{@render legend("average", "Average", `${pct(averageNow)} now`, null)}{/if}
        {#each chart.accounts as account (account.account_id)}
          {@const drawn = account.measured.length > 0 || account.forecast.length > 0}
          {@render legend(String(account.account_id), account.label, drawn ? pct(currentValue(account)) : "", drawn ? accountSeriesColor(account.slot) : "transparent", note(account))}
        {/each}
      </ul>
      <!-- Keeps its line while hidden: leaving the chart with a click must not move what is clicked. -->
      <p class={cn("pointer-events-none py-1 text-caption text-muted-foreground max-sm:hidden", !(keyboardHint && !shown) && "invisible")} aria-hidden="true" data-testid="pace-chart-keyhint">← → move through time · Esc back to now</p>
    </div>
    {#if keyText}<p class="text-caption text-muted-foreground" data-testid="pace-chart-key">{keyText}</p>{/if}

    <MoreOptions label="Resets as a table">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The named scroll region needs keyboard scrolling while it overflows.) -->
      <div class="-mx-3 overflow-x-auto" role="region" aria-label={`${engineName} resets`} tabindex={tableOverflows ? 0 : undefined} bind:this={tableBox} bind:clientWidth={tableWidth}>
        <Table.Root data-testid="pace-chart-table">
          <Table.Header>
            <Table.Row>
              <Table.Head class="whitespace-nowrap">Account</Table.Head>
              <Table.Head class="whitespace-nowrap">Reset</Table.Head>
              <Table.Head class="whitespace-nowrap text-right">Used at reset</Table.Head>
              <Table.Head class="whitespace-nowrap text-right">Expires unused</Table.Head>
              <Table.Head class="min-w-48">Basis</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each rows as row (row.key)}
              <Table.Row>
                <Table.Cell class="whitespace-nowrap font-medium">{row.label}</Table.Cell>
                <Table.Cell class="whitespace-nowrap"><Timestamp value={row.at} absolute /></Table.Cell>
                <Table.Cell class="whitespace-nowrap text-right">{row.used}</Table.Cell>
                <Table.Cell class="whitespace-nowrap text-right">{row.expiring}</Table.Cell>
                <Table.Cell class="min-w-48 text-muted-foreground">{row.note}</Table.Cell>
              </Table.Row>
            {:else}
              <Table.Row><Table.Cell colspan={5} class="text-muted-foreground">No reset in these two weeks.</Table.Cell></Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
      </div>
    </MoreOptions>
  {/if}
</div>
