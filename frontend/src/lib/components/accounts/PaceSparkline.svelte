<script lang="ts">
  /**
   * The Overview's small pace picture of one engine: the pool average from the chart's start to its
   * end, measured solid and forecast dashed on grey, "now" as a line, the stretches with no quota
   * left shaded, and the target as a faint line. No axes, no readout: the whole picture links to
   * the full chart on Accounts, and its accessible name is the server's one-sentence summary. It
   * draws with the chart's own scaling (`sparkFrame`, `linePaths`), so both pictures agree.
   */
  import type { PaceChart } from "#lib/api/accounts-pace.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { linePaths, sparkFrame } from "./pace-chart";

  let { chart, href, label, class: className }: { chart: PaceChart; href: string; label: string; class?: string } = $props();

  const W = 240;
  const H = 56;
  const frame = $derived(sparkFrame(chart, W, H));
  const measured = $derived(linePaths(chart.average.measured, frame));
  const forecast = $derived(linePaths(chart.average.forecast, frame));
  const nowX = $derived(frame.x(frame.now));
  const dry = $derived(chart.dry.map((span) => {
    const x = frame.x(Date.parse(span.from));
    return { x, width: Math.max(1.5, frame.x(Date.parse(span.until)) - x) };
  }));
  const summary = $derived(chart.summary.map((part) => ("at" in part ? formatDateTime(part.at) : part.text)).join("").trim());
  const drawn = $derived(measured.length > 0 || forecast.length > 0);
</script>

{#if drawn}
  <a {href} class={cn("block rounded-md outline-hidden ring-offset-background focus-visible:ring-2 focus-visible:ring-ring", className)}
    aria-label={`${label} quota pace${summary ? `: ${summary}` : ""}`} title="Open the pace forecast in Accounts" data-testid="pace-sparkline">
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" class="block h-14 w-full" aria-hidden="true">
      <rect x={nowX} y="0" width={Math.max(0, W - nowX)} height={H} class="fill-muted/70" />
      {#each dry as span, i (i)}
        <rect x={span.x} y="0" width={span.width} height={H} class="fill-warning-muted" />
      {/each}
      <line x1="0" x2={W} y1={frame.y(chart.target_percent)} y2={frame.y(chart.target_percent)} class="stroke-muted-foreground/30" stroke-dasharray="2 3" vector-effect="non-scaling-stroke" />
      <line x1={nowX} x2={nowX} y1="0" y2={H} class="stroke-muted-foreground/60" vector-effect="non-scaling-stroke" />
      {#each measured as path, i (i)}
        <path d={path.d} fill="none" class="stroke-foreground" stroke-width="1.75" stroke-dasharray={path.unobserved ? "1 3" : undefined} stroke-linejoin="round" vector-effect="non-scaling-stroke" />
      {/each}
      {#each forecast as path, i (i)}
        <path d={path.d} fill="none" class="stroke-foreground/70" stroke-width="1.75" stroke-dasharray="4 3" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
      {/each}
    </svg>
  </a>
{/if}
