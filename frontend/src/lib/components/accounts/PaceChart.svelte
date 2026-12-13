<script lang="ts">
  /**
   * The quota pace chart: each account's long-window usage from 7 days back to 7 days ahead,
   * the pool average as the thick line, every reset as a vertical mark with the level reached,
   * and the spans where the pool is empty. Left of "Now" is measured, right of it the server's
   * forecast at the current pace. The server sends every point and level
   * (`GET /admin/accounts/pace/chart`); this view scales them and reads them back for the
   * hover, the keyboard readout and the table (`pace-chart.ts`).
   */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import * as Collapsible from "#lib/components/ui/collapsible/index.ts";
  import { Timestamp } from "#lib/components/page/index.ts";
  import * as Table from "#lib/components/ui/table/index.ts";
  import type { PaceChart } from "#lib/api/accounts.ts";
  import { accountSeriesColor } from "#lib/constants/graph-palette.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { EXCLUSION_WORDS } from "./pace";
  import {
    PERCENT_TICKS, chartFrame, chartHasLines, chartHasUnobserved, currentValue, dayStep, dayTicks, drySpans, endLabels, linePaths, readout, resetMarks, resetRows,
  } from "./pace-chart";

  type Props = {
    chart: PaceChart;
    engineName: string;
  };
  let { chart, engineName }: Props = $props();

  let width = $state(0);
  const drawable = $derived(chartHasLines(chart));
  const probe = $derived(chartFrame(chart, width || 720, 0));
  const placed = $derived(resetMarks(chart, probe));
  const frame = $derived(chartFrame(chart, width || 720, placed.rows));
  const ticks = $derived(dayTicks(frame.from, frame.until, dayStep(frame)));
  const dotted = $derived(chartHasUnobserved(chart));
  const spans = $derived(drySpans(chart, frame));
  const ends = $derived(endLabels(chart, frame));
  const plotRight = $derived(frame.left + frame.plotWidth);
  const plotBottom = $derived(frame.top + frame.plotHeight);
  const nowX = $derived(frame.x(frame.now));
  /** Without a usage rate the server draws no forecast: no tint, no caption, the key says so. */
  const forecasting = $derived(chart.demand_per_hour !== null);
  /** The axis caption, shortened or left out where it would run into "Now" (about 13 px each side). */
  const caption = $derived(
    !frame.compact && nowX - 13 > 2 + 140 ? "Used (100 % = used up)" : nowX - 13 > 2 + 48 ? "Used %" : null,
  );
  const rows = $derived(resetRows(chart));
  const dayFormat = $derived(new Intl.DateTimeFormat(undefined, frame.compact ? { weekday: "short" } : { weekday: "short", day: "numeric" }));

  // Hover and keyboard readout: one instant, every line's value there.
  let at = $state<number | null>(null);
  /** The reset table's scroll box: a tab stop only while it is wider than its box. */
  let tableBox = $state<HTMLElement | null>(null);
  let tableWidth = $state(0);
  const tableOverflows = $derived(Boolean(tableBox && tableWidth > 0 && tableBox.scrollWidth > tableWidth + 1));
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
  const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v)} %`);
  const readoutText = $derived(
    shown
      ? `${formatDateTime(shown.at)}${shown.forecast ? ", forecast" : ""}${shown.empty ? ", pool empty" : ""}: ${shown.rows.map((r) => `${r.label} ${pct(r.value)}`).join(", ")}${shown.resets.length ? `. Reset: ${shown.resets.map((r) => r.text).join(", ")}` : ""}`
      : "",
  );
  const tipLeft = $derived(shown ? Math.min(Math.max(frame.x(shown.at) + 12, 0), Math.max(0, frame.width - 216)) : 0);
  const tipFlip = $derived(shown ? frame.x(shown.at) + 12 + 216 > frame.width && frame.x(shown.at) - 228 > 0 : false);

  const counted = $derived(chart.accounts.filter((a) => a.counted));
  const description = $derived.by(() => {
    const parts = [`${engineName} quota usage per account from ${formatDateTime(frame.from)} to ${formatDateTime(frame.until)}; left of now ${chart.history ? "measured" : "the newest reading"}, ${forecasting ? "right of now forecast at the current pace" : "no forecast without a usage rate"}.`];
    for (const a of chart.accounts) {
      const value = currentValue(a);
      const next = a.resets.find((r) => r.when === "future");
      parts.push(
        a.counted
          ? `${a.label}: ${pct(value)} now${next ? `, resets ${formatDateTime(next.at)}${next.used_percent !== null ? ` at about ${Math.round(next.used_percent)} %` : ""}` : ""}.`
          : `${a.label}: not counted (${a.excluded_reason ? EXCLUSION_WORDS[a.excluded_reason] : "no reading"}).`,
      );
    }
    const avg = chart.average.forecast[0] ?? chart.average.measured[chart.average.measured.length - 1];
    if (counted.length > 1 && avg) parts.push(`Average ${pct(avg.used)} now.`);
    for (const d of chart.dry) parts.push(`Pool empty from ${formatDateTime(d.from)} to ${formatDateTime(d.until)}.`);
    return parts.join(" ");
  });

  /** Legend note for an account: why it is not counted, or how its line is to be read. */
  function note(a: PaceChart["accounts"][number]): string {
    if (!a.counted) return `not counted: ${a.excluded_reason ? EXCLUSION_WORDS[a.excluded_reason] : "no reading"}`;
    if (a.freshness === "assumed_reset") return "reset passed, not read since: assumed 0 %";
    if (a.freshness === "aged") return "last reading is older";
    return "";
  }
</script>

<!-- One column that never grows past the panel: the reset table scrolls inside it instead. -->
<div class="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2" data-testid="pace-chart">
  <div class="relative min-w-0" bind:clientWidth={width}>
    {#if !drawable}
      <p class="text-body-sm text-muted-foreground" data-testid="pace-chart-empty">No usage to draw yet: no account has a reading.</p>
    {:else if width > 0}
      <!-- The chart is one time slider for keyboards and screen readers: arrow keys move the readout. -->
      <p class="sr-only" id={`pace-chart-desc-${chart.engine}`}>{description}</p>
      <div
        class="rounded-md focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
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
          <!-- The forecast side, tinted so measured and forecast read apart at a glance. -->
          {#if forecasting}
            <rect x={nowX} y={frame.top} width={Math.max(0, plotRight - nowX)} height={frame.plotHeight} class="fill-muted/60" />
          {/if}
          <!-- Empty pool: amber, hatched and edged, so it does not rest on hue alone. -->
          <defs>
            <pattern id={`pace-empty-${chart.engine}`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="6" class="stroke-warning" stroke-width="1.5" />
            </pattern>
          </defs>
          {#each spans as span (span.from)}
            <rect x={span.x} y={frame.top} width={span.width} height={frame.plotHeight} class="fill-warning-muted" />
            <rect x={span.x} y={frame.top} width={span.width} height={frame.plotHeight} fill={`url(#pace-empty-${chart.engine})`} opacity="0.55" />
            <line x1={span.x} x2={span.x} y1={frame.top} y2={plotBottom} class="stroke-warning" stroke-width="1.5" />
            <line x1={span.x + span.width} x2={span.x + span.width} y1={frame.top} y2={plotBottom} class="stroke-warning" stroke-width="1.5" />
          {/each}

          {#each PERCENT_TICKS as tick (tick)}
            <line x1={frame.left} x2={plotRight} y1={frame.y(tick)} y2={frame.y(tick)} class="stroke-border" stroke-width="1" />
            {#if !frame.compact || tick % 50 === 0}
              <text x={frame.left - 6} y={frame.y(tick) + 4} text-anchor="end" class="fill-muted-foreground tabular-nums">{tick}{frame.compact ? "" : " %"}</text>
            {/if}
          {/each}
          {#if chart.target_percent < 100}
            <line x1={frame.left} x2={plotRight} y1={frame.y(chart.target_percent)} y2={frame.y(chart.target_percent)} class="stroke-muted-foreground" stroke-width="1" stroke-dasharray="2 3" />
            <text x={frame.left + 4} y={frame.y(chart.target_percent) - 4} class="fill-muted-foreground">Target {chart.target_percent} %</text>
          {/if}

          {#each ticks as tick (tick)}
            <line x1={frame.x(tick)} x2={frame.x(tick)} y1={plotBottom} y2={plotBottom + 4} class="stroke-border" stroke-width="1" />
            <text x={frame.x(tick)} y={plotBottom + 17} text-anchor="middle" class="fill-muted-foreground">{dayFormat.format(tick)}</text>
          {/each}

          <!-- Resets and empty spans: every stem first, then every label on a halo, so no stem paints over a label. -->
          {#each placed.empties as mark (mark.from)}
            {#if mark.row !== null}
              <line x1={mark.x} x2={mark.x} y1={18 + mark.row * 14 - 4} y2={frame.top} class="stroke-warning" stroke-width="1.5" data-stem />
            {/if}
          {/each}
          {#each placed.marks as mark (`${mark.account_id}-${mark.at}`)}
            <line x1={mark.x} x2={mark.x} y1={mark.row === null ? frame.top : 18 + mark.row * 14 - 4} y2={plotBottom} stroke={accountSeriesColor(mark.slot)} stroke-width="1" stroke-dasharray={mark.when === "future" ? "3 3" : undefined} data-stem />
          {/each}
          {#each placed.empties as mark (mark.from)}
            {#if mark.row !== null}
              <text x={mark.anchorEnd ? mark.x - 4 : mark.x + 4} y={18 + mark.row * 14 + 6} text-anchor={mark.anchorEnd ? "end" : "start"} class="fill-warning-muted-foreground stroke-background font-semibold" stroke-width="4" stroke-linejoin="round" paint-order="stroke" data-mark-label>Empty</text>
            {/if}
          {/each}
          {#each placed.marks as mark (`${mark.account_id}-${mark.at}`)}
            {#if mark.row !== null}
              <text x={mark.anchorEnd ? mark.x - 4 : mark.x + 4} y={18 + mark.row * 14 + 6} text-anchor={mark.anchorEnd ? "end" : "start"} class="fill-foreground stroke-background" stroke-width="4" stroke-linejoin="round" paint-order="stroke" data-mark-label>{mark.text}</text>
            {/if}
          {/each}

          <!-- Account lines: measured solid (dotted where nothing was read), forecast dashed. -->
          {#each chart.accounts as account (account.account_id)}
            {@const color = accountSeriesColor(account.slot)}
            {#each linePaths(account.measured, frame) as part, i (i)}
              <path d={part.d} fill="none" stroke={color} stroke-width={account.counted ? 2 : 1.25} stroke-linejoin="round" stroke-linecap="round" stroke-dasharray={part.unobserved ? "1 4" : undefined} />
            {/each}
            {#if account.measured.length && !chart.history}
              <circle cx={frame.x(Date.parse(account.measured[0].at))} cy={frame.y(account.measured[0].used)} r="4" fill={color} class="stroke-card" stroke-width="2" />
            {/if}
            <!-- Forecasts thinner than the measured lines, so the average leads on that side. -->
            {#each linePaths(account.forecast, frame) as part, i (i)}
              <path d={part.d} fill="none" stroke={color} stroke-width="1.5" stroke-linejoin="round" stroke-dasharray="6 4" />
            {/each}
          {/each}

          <!-- The pool average: ink, thick, on a surface halo so it stays readable over the accounts. -->
          {#if counted.length > 1}
            {#each [chart.average.measured, chart.average.forecast] as line, i (i)}
              {#each linePaths(line, frame) as part, j (j)}
                <path d={part.d} fill="none" class="stroke-card" stroke-width="7" stroke-linejoin="round" />
                <path d={part.d} fill="none" class="stroke-foreground" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray={i === 1 ? "8 5" : undefined} />
              {/each}
            {/each}
          {/if}

          <line x1={nowX} x2={nowX} y1={frame.top - 4} y2={plotBottom} class="stroke-foreground" stroke-width="1" data-testid="pace-chart-now" />
          <text x={nowX} y={11} text-anchor="middle" class="fill-foreground font-medium">Now</text>
          {#if forecasting && plotRight - nowX > 80}
            <text x={plotRight} y={11} text-anchor="end" class="fill-muted-foreground">Forecast</text>
          {/if}
          {#if caption}
            <text x={2} y={11} class="fill-muted-foreground" data-testid="pace-chart-caption">{caption}</text>
          {/if}
          {#if chart.history && !frame.compact && nowX - frame.left > 230}
            <text x={nowX - 20} y={11} text-anchor="end" class="fill-muted-foreground">Measured</text>
          {/if}

          {#each ends as label (label.key)}
            {#if Math.abs(label.y - label.lineY) > 3}
              <line x1={plotRight + 1} x2={plotRight + 5} y1={label.lineY} y2={label.y} class="stroke-muted-foreground" stroke-width="1" />
            {/if}
            <text x={plotRight + 8} y={label.y + 4} class={label.slot === null ? "fill-foreground font-semibold" : "fill-foreground"}>{label.text}</text>
          {/each}

          {#if shown}
            <line x1={frame.x(shown.at)} x2={frame.x(shown.at)} y1={frame.top} y2={plotBottom} class="stroke-foreground" stroke-width="1" stroke-opacity="0.5" />
          {/if}
          <rect
            x={frame.left}
            y={frame.top}
            width={frame.plotWidth}
            height={frame.plotHeight}
            fill="transparent"
            onpointermove={point}
            onpointerdown={point}
            onpointerleave={leave}
            role="presentation"
          />
        </svg>
        {#if !(shown && frame.compact)}
          <!-- The line keeps its space while hidden: leaving the chart with a click must not move what is clicked. -->
          <p class={["pointer-events-none mt-1 text-caption text-muted-foreground", !(keyboardHint && !shown) && "invisible"]} aria-hidden="true" data-testid="pace-chart-keyhint">← → move through time · Esc back to now</p>
        {/if}
        {#if shown}
          <!-- Compact: the readout docks under the plot instead of covering the lines it reports. -->
          <div
            class={frame.compact
              ? "pointer-events-none mt-1 rounded-lg border border-border/80 bg-popover p-2 text-caption text-popover-foreground"
              : "pointer-events-none absolute z-10 w-52 rounded-lg border border-border/80 bg-popover p-2 text-caption text-popover-foreground shadow-pop"}
            style={frame.compact ? undefined : `left: ${tipFlip ? frame.x(shown.at) - 220 : tipLeft}px; top: ${frame.top + 4}px`}
            data-testid="pace-chart-tip"
          >
            <p class="font-medium"><Timestamp value={shown.at} absolute /></p>
            {#if shown.forecast}<p class="text-muted-foreground">Forecast</p>{/if}
            {#if shown.empty}<p class="text-warning-muted-foreground">Pool empty</p>{/if}
            <ul class="mt-1 grid gap-0.5">
              {#each shown.rows as row (row.key)}
                <li class="flex items-center gap-2">
                  <span class={row.slot === null ? "h-1 w-3 shrink-0 rounded-full bg-foreground" : "h-0.5 w-3 shrink-0 rounded-full"} style={row.slot === null ? undefined : `background-color: ${accountSeriesColor(row.slot)}`}></span>
                  <span class="min-w-0 flex-1 truncate">{row.label}</span>
                  <span class="font-semibold tabular-nums">{pct(row.value)}</span>
                </li>
              {/each}
            </ul>
            {#each shown.resets as reset (reset.text)}<p class="mt-1 text-muted-foreground">Reset: {reset.text}</p>{/each}
          </div>
        {/if}
      </div>
    {:else}
      <div class="h-64" aria-hidden="true"></div>
    {/if}
  </div>

  {#if drawable}
    <!-- Legend: every line by name with its value now, then how to read the strokes. -->
    <ul class="flex flex-wrap gap-x-4 gap-y-1 text-body-sm" data-testid="pace-chart-legend">
      {#if counted.length > 1}
        <li class="flex items-center gap-1.5">
          <span class="h-1 w-4 rounded-full bg-foreground" aria-hidden="true"></span>
          <span class="font-medium">Average</span>
          <span class="tabular-nums text-muted-foreground">{pct((chart.average.forecast[0] ?? chart.average.measured[chart.average.measured.length - 1])?.used ?? null)} now</span>
        </li>
      {/if}
      {#each chart.accounts as account (account.account_id)}
        {@const n = note(account)}
        <li class="flex items-center gap-1.5">
          {#if account.measured.length || account.forecast.length}
            <span class="h-0.5 w-4 rounded-full" style="background-color: {accountSeriesColor(account.slot)}" aria-hidden="true"></span>
          {:else}
            <!-- Not drawn: no line sample, so the legend promises no line. -->
            <span class="w-4" aria-hidden="true"></span>
          {/if}
          <span class="font-medium">{account.label}</span>
          <span class="tabular-nums text-muted-foreground">{[account.measured.length || account.forecast.length ? `${pct(currentValue(account))} now` : "", n].filter(Boolean).join(" · ")}</span>
        </li>
      {/each}
    </ul>
    <p class="text-caption text-muted-foreground" data-testid="pace-chart-key">
      {chart.history ? "Solid: measured." : "Dot: the newest reading."}{dotted ? " Dotted: no reading in between." : ""} {forecasting ? "Dashed on grey: forecast at the current pace." : "No forecast without a usage rate."} Vertical marks: resets, {frame.compact ? "with the level reached and what expires in the table below" : `with the level reached and the points below the ${chart.target_percent} % target that expire there`}.{spans.length ? " Amber, hatched: the pool is empty." : ""}
      {#if !chart.history}{engineName} keeps only the newest reading, so there is no measured history: each account shows that reading held to now.{/if}
    </p>

    <Collapsible.Root class="min-w-0">
      <Collapsible.Trigger class="group -ml-2 flex min-h-9 items-center gap-1.5 rounded-md px-2 text-body-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight class="h-4 w-4 transition-transform group-data-[state=open]:rotate-90" aria-hidden="true" />
        Resets as a table
      </Collapsible.Trigger>
      <Collapsible.Content class="pb-2 pt-1">
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (The named scroll region needs keyboard scrolling while it overflows.) -->
        <div class="overflow-x-auto" role="region" aria-label={`${engineName} resets`} tabindex={tableOverflows ? 0 : undefined} bind:this={tableBox} bind:clientWidth={tableWidth}>
          <Table.Root data-testid="pace-chart-table">
            <Table.Header>
              <Table.Row>
                <Table.Head class="whitespace-nowrap">Account</Table.Head>
                <Table.Head class="whitespace-nowrap">Reset</Table.Head>
                <Table.Head class="whitespace-nowrap text-right">Used at reset</Table.Head>
                <Table.Head class="whitespace-nowrap text-right">Points expiring</Table.Head>
                <Table.Head class="min-w-48">Basis</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each rows as row (row.key)}
                <Table.Row>
                  <Table.Cell class="whitespace-nowrap font-medium">{row.label}</Table.Cell>
                  <Table.Cell class="whitespace-nowrap"><Timestamp value={row.at} absolute /></Table.Cell>
                  <Table.Cell class="whitespace-nowrap text-right tabular-nums">{row.used}</Table.Cell>
                  <Table.Cell class="whitespace-nowrap text-right tabular-nums">{row.expiring}</Table.Cell>
                  <Table.Cell class="min-w-48 text-muted-foreground">{row.note}</Table.Cell>
                </Table.Row>
              {:else}
                <Table.Row><Table.Cell colspan={5} class="text-muted-foreground">No reset in these two weeks.</Table.Cell></Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  {/if}
</div>
