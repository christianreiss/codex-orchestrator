<script lang="ts">
  /**
   * A live entity card in a Chatty answer (host, account, workflow run). The
   * server reads the entity with the operator's permission when it sends the
   * answer and checks every field; the panel checks the shape again
   * (elements.ts `entityCard`) and shows only what passed. It reuses the
   * console's own meter, so the card reads like the page it links to. A card
   * is a snapshot from when the answer was written: absolute times only
   * (when the state was reported, and "as of" the answer), never ticking.
   */
  import { resolve } from "$app/paths";
  import { Badge, type BadgeVariant } from "#lib/components/ui/badge/index.ts";
  import { formatDateTime, formatTime, toDate } from "#lib/utils/format.ts";
  import UsageMeter from "#lib/components/dashboard/UsageMeter.svelte";
  import { NEAR_QUOTA_PERCENT } from "#lib/components/accounts/account-state.ts";
  import type { CardTone, EntityCardData } from "./elements";
  import Server from "@lucide/svelte/icons/server";
  import UserRoundCog from "@lucide/svelte/icons/user-round-cog";
  import Waypoints from "@lucide/svelte/icons/waypoints";

  /** `asOf`: when the answer was written; the card is a snapshot from then, never refreshed. */
  let { card, asOf, onNavigate }: { card: EntityCardData; asOf: string; onNavigate: (event: MouseEvent, path: string) => void } = $props();
  const icons = { host: Server, account: UserRoundCog, workflow_run: Waypoints } as const;
  const Icon = $derived(icons[card.kind]);
  const badge: Record<CardTone, BadgeVariant> = { success: "success", warning: "warning", danger: "danger", neutral: "secondary" };
  /** Absolute, compact: the time alone on the answer's day, the date too otherwise; the full zoned time is the accessible detail (INT-6). */
  const sameDay = (at: string) => toDate(at)?.toDateString() === toDate(asOf)?.toDateString();
  const short = (at: string) => (sameDay(at) ? formatTime(at) : formatDateTime(at));
  const toneText: Record<CardTone, string> = { success: "text-success", warning: "text-warning", danger: "text-destructive", neutral: "" };
</script>

<article class="chatty-entity my-3 min-w-0 rounded-lg border bg-card p-3" aria-label={`${card.kicker}: ${card.title}`}>
  <header class="flex min-w-0 items-start gap-2">
    <Icon size={16} class="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      <p class="text-caption text-muted-foreground">{card.kicker}</p>
      <h3 class="break-words text-body font-semibold">{card.title}</h3>
    </div>
    {#if card.status}<Badge variant={badge[card.status.tone]} class="shrink-0">{card.status.label}</Badge>{/if}
  </header>

  {#if card.fields.length}
    <dl class="entity-fields mt-2 grid min-w-0 gap-x-3 gap-y-1 text-body-sm">
      {#each card.fields as field (field.label)}
        <dt class="text-muted-foreground">{field.label}</dt>
        <dd class="min-w-0 break-words {field.tone ? toneText[field.tone] : ''}">{#if field.at}{@render when(field.at)}{:else}{field.value}{/if}</dd>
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
            <!-- The bar's colour is not the only cue (VIS-4): from the console's one "near quota" line (80 %) the meter says so in words. -->
            <p class="mt-0.5 text-caption text-muted-foreground">{#if near}<span class="font-medium {meter.percent >= 90 ? 'text-destructive' : 'text-warning'}">Near quota</span>{meter.resets_at ? " · " : ""}{/if}{#if meter.resets_at}{near ? "resets" : "Resets"} {@render when(meter.resets_at)}{/if}</p>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  <footer class="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
    <!-- Two facts with a gap, no separator glyph: a "·" would hang at the line end when they wrap (320 px). -->
    <p class="flex min-w-0 flex-wrap gap-x-3 text-caption text-muted-foreground">
      {#if card.updated}<span class="whitespace-nowrap">{card.updated.label} {@render when(card.updated.at)}</span>{/if}<span class="whitespace-nowrap">As of {@render when(asOf)}</span>
    </p>
    <a class="chatty-element ml-auto inline-flex items-center rounded text-body-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      href={resolve(card.path.slice(1))} onclick={(e) => onNavigate(e, card.path)}>{card.link_label}</a>
  </footer>
</article>

{#snippet when(at: string)}<time class="whitespace-nowrap" datetime={at} title={formatDateTime(at)} aria-label={formatDateTime(at)}>{short(at)}</time>{/snippet}

<style>
  .entity-fields { grid-template-columns: minmax(5.5rem, auto) 1fr; }
  /* Narrow answers (the 320 px reflow; a 390 px phone still fits both): label above value, meter label above its bar. */
  .chatty-entity { container-type: inline-size; }
  @container (max-width: 18rem) {
    .entity-fields { grid-template-columns: 1fr; }
    .entity-fields dd { margin-bottom: .25rem; }
  }
  .chatty-entity :global(.entity-meter > span:first-child) { width: 4.5rem; }
</style>
