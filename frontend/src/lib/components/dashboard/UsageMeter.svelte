<script lang="ts">
  /**
   * Quota meter: horizontal bar showing live + cached fractions of a limit.
   * `inline` lays label, bar and value on one line for dense lists.
   */
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    /** Total percent used (0-100+). Anything > 100 clamps and tints the bar red. */
    usedPercent: number;
    /** Optional portion of `usedPercent` that came from cached data. */
    cachedPercent?: number | null;
    label?: string;
    /** Accessible name when the meter has no visible label (a table column names it). */
    ariaLabel?: string;
    /** Spoken value when the visible `valueLabel` is terse ("19%" shown, "19% used" read). */
    ariaValueText?: string;
    /** Trailing label rendered to the right of the bar (e.g. "47%"). */
    valueLabel?: string;
    inline?: boolean;
    /** How far "now" is through the quota period (0-100); draws a marker so usage can be read against time. */
    elapsedPercent?: number | null;
    /**
     * `level` (default) tints the bar by how full it is. `calm` keeps it `primary`: the caller knows
     * the reading has no consequence yet (another account of the pool still has room).
     */
    tone?: "level" | "calm";
    /** Width of the inline value column; `w-10` fits a bare "100%" and leaves the bar more room. */
    valueClass?: string;
    class?: string;
  };

  let { usedPercent, cachedPercent = null, label, ariaLabel, ariaValueText, valueLabel, inline = false, elapsedPercent = null, tone = "level", valueClass = "w-16", class: className }: Props = $props();

  const clamped = $derived(Math.max(0, Math.min(110, Number.isFinite(usedPercent) ? usedPercent : 0)));
  const cached = $derived(
    cachedPercent === null || !Number.isFinite(cachedPercent) ? 0 : Math.max(0, Math.min(clamped, cachedPercent ?? 0)),
  );
  const live = $derived(Math.max(0, clamped - cached));
  const overLimit = $derived(clamped > 100);
  const elapsed = $derived(elapsedPercent !== null && Number.isFinite(elapsedPercent) ? Math.max(0, Math.min(100, elapsedPercent)) : null);
  const elapsedText = $derived(elapsed === null ? null : `${Math.round(elapsed)}% of the period elapsed`);
  const meterTone = $derived(tone === "calm" ? "bg-primary" : overLimit || clamped >= 90 ? "bg-destructive" : clamped >= 70 ? "bg-warning" : "bg-primary");
</script>

{#snippet bar()}
  <div class="relative w-full">
  <div
    class={cn("relative w-full overflow-hidden rounded-full bg-muted-foreground/15", inline ? "h-1.5" : "h-2")}
    role="meter"
    aria-valuenow={Math.round(Math.min(100, clamped))}
    aria-valuetext={elapsedText ? `${ariaValueText ?? valueLabel ?? `${Math.round(clamped)}% used`}, ${elapsedText}` : (ariaValueText ?? valueLabel ?? `${Math.round(clamped)}% used`)}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-label={ariaLabel ?? label ?? "usage"}
  >
    {#if cached > 0}
      <div class="absolute inset-y-0 left-0 bg-muted-foreground/40" style="width: {Math.min(100, cached)}%" title="Cached"></div>
    {/if}
    {#if live > 0}
      <div
        class={cn("absolute inset-y-0 transition-[width] duration-300", meterTone)}
        style="left: {Math.min(100, cached)}%; width: {Math.min(100 - Math.min(100, cached), live)}%"
        title="Live"
      ></div>
    {/if}
    {#if overLimit}<div class="absolute inset-y-0 right-0 w-px bg-destructive/80" aria-hidden="true"></div>{/if}
  </div>
  {#if elapsed !== null}
    <!-- "Today": where the period stands. Outside the clipped track so it stays visible over any fill. -->
    <div
      class="pointer-events-none absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-1 ring-background"
      style="left: {elapsed}%"
      data-testid="elapsed-marker"
      title={elapsedText}
      aria-hidden="true"
    ></div>
  {/if}
  </div>
{/snippet}

{#if inline}
  <!-- Wraps instead of overrunning its cell: with large text on a phone the value drops under the bar (ACC-4). -->
  <div class={cn("flex flex-wrap items-center gap-x-2 gap-y-1 text-body-sm", className)}>
    {#if label}<span class="w-28 max-w-full shrink-0 truncate text-muted-foreground">{label}</span>{/if}
    <div class="min-w-[min(4rem,100%)] flex-1">{@render bar()}</div>
    {#if valueLabel}<span class={cn("shrink-0 text-right tabular-nums", valueClass, overLimit && "text-destructive")}>{valueLabel}</span>{/if}
  </div>
{:else}
  <div class={cn("flex flex-col gap-1.5", className)}>
    {#if label || valueLabel}
      <div class="flex items-baseline justify-between text-body-sm">
        {#if label}<span class="font-medium text-muted-foreground">{label}</span>{:else}<span></span>{/if}
        {#if valueLabel}<span class={cn("font-medium tabular-nums", overLimit ? "text-destructive" : "text-foreground")}>{valueLabel}</span>{/if}
      </div>
    {/if}
    {@render bar()}
  </div>
{/if}
