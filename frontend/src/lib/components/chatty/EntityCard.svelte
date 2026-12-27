<script lang="ts">
  /**
   * One host, account or workflow run inside an answer. The server reads it with the operator's permissions when
   * it writes the answer, and `entityCard` (elements.ts) shows only what passes the client's own check. A card is
   * a snapshot: its times are absolute and never tick.
   */
  import { resolve } from "$app/paths";
  import { NEAR_QUOTA_PERCENT } from "#lib/components/accounts/account-state.ts";
  import UsageMeter from "#lib/components/dashboard/UsageMeter.svelte";
  import { StatusDot } from "#lib/components/page/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { formatDateTime, formatTime, toDate } from "#lib/utils/format.ts";
  import type { CardTone, EntityCardData } from "./elements";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";

  /** `asOf`: when the answer was written. */
  let { card, asOf, onNavigate }: { card: EntityCardData; asOf: string; onNavigate: (event: MouseEvent, path: string) => void } = $props();
  const TONE = {
    success: { dot: "on", text: "" },
    warning: { dot: "attention", text: "text-warning" },
    danger: { dot: "failed", text: "text-destructive" },
    neutral: { dot: null, text: "" },
  } as const satisfies Record<CardTone, unknown>;
  /** The time alone on the answer's own day, with its date otherwise; the title has it exactly (INT-6). */
  const short = (at: string) => (toDate(at)?.toDateString() === toDate(asOf)?.toDateString() ? formatTime(at, { zone: false }) : formatDateTime(at));
</script>

<article class="chatty-entity min-w-0 rounded-xl border p-4 text-body" aria-label={`${card.kicker}: ${card.title}`}>
  <header class="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-1">
    <div class="min-w-0">
      <p class="text-body-sm text-muted-foreground">{card.kicker}</p>
      <h3 class="break-words font-semibold">{card.title}</h3>
    </div>
    {#if card.status}
      {@const { dot, text } = TONE[card.status.tone]}
      <p class={cn("flex items-center gap-2 text-body-sm", text)}>{#if dot}<StatusDot state={dot} />{/if}{card.status.label}</p>
    {/if}
  </header>

  {#if card.fields.length}
    <dl class="entity-fields mt-3 grid min-w-0 gap-x-4 gap-y-1">
      {#each card.fields as field (field.label)}
        <dt class="text-muted-foreground">{field.label}</dt>
        <dd class={cn("min-w-0 break-words", field.tone && TONE[field.tone].text)}>{#if field.at}{@render when(field.at)}{:else}{field.value}{/if}</dd>
      {/each}
    </dl>
  {/if}

  {#if card.meters.length}
    <div class="mt-3 space-y-2">
      {#each card.meters as meter (meter.label)}
        {@const near = meter.percent >= NEAR_QUOTA_PERCENT}
        <div class="min-w-0">
          <UsageMeter usedPercent={meter.percent} label={meter.label} valueLabel={`${meter.percent}%`} inline class="entity-meter" />
          {#if near || meter.resets_at}
            <p class="mt-0.5 text-body-sm text-muted-foreground">{#if near}<span class={cn("font-medium", meter.percent >= 90 ? "text-destructive" : "text-warning")}>Near quota</span>{meter.resets_at ? " · " : ""}{/if}{#if meter.resets_at}{near ? "resets" : "Resets"} {@render when(meter.resets_at)}{/if}</p>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  <footer class="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1">
    <!-- Two facts with a gap, no separator glyph: a "·" would hang at the line's end when they wrap (320 px). -->
    <p class="flex min-w-0 flex-wrap gap-x-3 text-body-sm text-muted-foreground">
      {#if card.updated}<span class="whitespace-nowrap">{card.updated.label} {@render when(card.updated.at)}</span>{/if}<span class="whitespace-nowrap">As of {@render when(asOf)}</span>
    </p>
    <a class="group/way inline-flex min-h-7 items-center gap-1.5 rounded-sm font-medium text-primary outline-hidden focus-visible:ring-2 focus-visible:ring-ring" href={resolve(card.path.slice(1))} onclick={(e) => onNavigate(e, card.path)}><span class="underline-offset-4 group-hover/way:underline">{card.link_label}</span><ArrowRight class="h-3.5 w-3.5 shrink-0 transition-transform duration-operator group-hover/way:translate-x-0.5" aria-hidden="true" /></a>
  </footer>
</article>

{#snippet when(at: string)}<time class="whitespace-nowrap tabular-nums" datetime={at} title={formatDateTime(at)} aria-label={formatDateTime(at)}>{short(at)}</time>{/snippet}

<style>
  .chatty-entity { container-type: inline-size; }
  .entity-fields { grid-template-columns: minmax(5.5rem, auto) minmax(0, 1fr); }
  /* Label above value once both side by side leave no room (320 px, large text). */
  @container (max-width: 18rem) {
    .entity-fields { grid-template-columns: minmax(0, 1fr); }
    .entity-fields dd { margin-bottom: .25rem; }
  }
  .chatty-entity :global(.entity-meter > span:first-child) { width: 4.5rem; }
</style>
