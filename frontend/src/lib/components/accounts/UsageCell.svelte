<script lang="ts">
  /**
   * One fixed-width usage cell of an account row (5-hour or Weekly): a bar, the percent right-aligned
   * and one caption line ("resets in 2 days · read 27 h ago"). No reading is "—", never 0%. The bar is
   * coloured by consequence, not by percent alone: a full account whose engine still has another
   * account with room is the pool working (`calm`, primary); warning and danger at the shared usage
   * levels (`usageLevel`: 80 % and 95 %) only when nothing covers it. A stale reading keeps that colour (greying it read as "broken");
   * its age is in the caption. The reading's time, the pace mark (weekly), an off-schedule reset
   * and any emulation note sit in the cell's tooltip, and the detail row repeats them. An account
   * with a quota reserve gets a tick at 100 - reserve: from there on the quota is the operator's.
   *
   * This is the shared quota row anatomy (docs/contracts/status-terms.json `quota_colour`): label,
   * bar, percent, "resets in", and one optional status sentence. A full window says so in words,
   * "At limit · back in 2 hours 53 minutes", in danger only when nothing covers it (FR-14).
   */
  import { readingAge, untilPrecise, usageLevel, windowFull, type UsageCell } from "./account-state";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    cell: UsageCell | null;
    /** The column's name: "5-hour" or "Weekly", also the label above the bar on phones, where the header is hidden. */
    column: string;
    accountName: string;
    /** When the reading was taken, if it is not current. */
    staleSince?: string | null;
    stale?: boolean;
    /** Further lines for the tooltip (pace mark, emulation note). */
    notes?: string[];
    /** Another account of the engine has room: a high reading is not a warning. */
    calm?: boolean;
    /** The window came back before its scheduled reset within the last day. */
    early?: boolean;
    /** Work continues past 100 % (a stale emulated window): no "At limit". */
    allowed?: boolean;
    /**
     * The provider refused the account at this window's limit until then: the cell says "At limit · back in …".
     * Its figure is then the refusal's 100 % (`usageCells`), so the older reading's age is left off (2026-12-16).
     */
    refusedUntil?: string | null;
  };
  let { cell, column, accountName, staleSince = null, stale = false, notes = [], calm = false, early = false, allowed = false, refusedUntil = null }: Props = $props();

  const used = $derived(cell && typeof cell.used === "number" && Number.isFinite(cell.used) ? cell.used : null);
  const clamped = $derived(used === null ? 0 : Math.min(100, Math.max(0, used)));
  const level = $derived(calm ? "ok" : usageLevel(used));
  const tone = $derived(level === "critical" ? "bg-destructive" : level === "warn" ? "bg-warning" : "bg-primary");
  // The figure never straddles the fill's edge (C-8): from half full it sits inside the fill in the
  // fill's own foreground colour, below that just past the fill's end in the text ink. Half the
  // track always holds "100%", also at 320 px with 200 % text once the meters stack.
  const onFill = $derived(tone === "bg-destructive" ? "text-destructive-foreground" : tone === "bg-warning" ? "text-warning-foreground" : "text-primary-foreground");
  const inside = $derived(clamped >= 50);
  const figure = $derived(used === null ? "" : `${Math.round(used)}%`);
  // Quota reserve: the share kept for the operator's own use, marked where it begins.
  const reserve = $derived(cell?.reserve && cell.reserve > 0 ? Math.min(100, cell.reserve) : 0);
  const reserveText = $derived(reserve ? `${reserve}% reserved for your own use from ${100 - reserve}%` : "");
  const reset = $derived.by(() => {
    if (cell && cell.used !== null && !cell.reset) return "reset time unavailable";
    const at = cell?.reset ? Date.parse(cell.reset) : NaN;
    if (!Number.isFinite(at)) return "";
    // The same compact words as the summary ("2 d 5 h"), so one reset reads the same everywhere.
    if (at <= Date.now()) return "reset passed";
    return `resets in ${untilPrecise(at)}`;
  });
  // The one status sentence: a full window, coloured by consequence like the bar.
  // A stale reading is the last known one, not a block: it keeps "resets in".
  const refusedAt = $derived(refusedUntil ? Date.parse(refusedUntil) : NaN);
  const refused = $derived(Number.isFinite(refusedAt) && refusedAt > Date.now());
  const atLimit = $derived(refused || (windowFull(used) && !stale && !allowed));
  const aged = $derived(stale && !refused);
  const age = $derived(aged && used !== null ? readingAge(staleSince) : "");
  // The window's own name ("Period" for Grok) wins over the column's word; on phones it is the label above the bar.
  const windowWord = $derived(cell?.label || column);
  const rest = $derived([early ? "reset early" : "", atLimit ? "" : reset].filter(Boolean).join(" · "));
  const caption = $derived([cell?.label, rest].filter(Boolean).join(" · "));
  const limitText = $derived(
    !atLimit ? "" : refused ? `At limit · back in ${untilPrecise(refusedAt)}` : ["At limit", reset.replace(/^resets in /, "back in ")].filter(Boolean).join(" · "),
  );
  const staleCaption = $derived(aged && used !== null ? (age ? `read ${age}` : "last known") : "");
  const tip = $derived(aged || notes.length > 0 || reserve > 0);
  const name = $derived(`${column}${cell?.label ? ` (${cell.label})` : ""} usage of ${accountName}: ${used === null ? "no reading" : `${Math.round(used)}%`}${reset ? `, ${reset}` : ""}${refused ? ", at limit: the provider refused a turn" : ""}${aged ? ", last known reading" : ""}${reserveText ? `, ${reserveText}` : ""}`);
</script>

{#snippet body()}
  <span class="grid w-full gap-0.5">
    <!-- On phones the column header is hidden: the window keeps its long word ("5-hour", "Weekly"), the Overview's (C-10). -->
    <span class="whitespace-nowrap text-caption text-muted-foreground sm:hidden" aria-hidden="true" data-testid="usage-window">{windowWord}</span>
    <span class="flex items-center gap-2">
      {#if used === null}
        <span class="flex-1 text-body-sm text-muted-foreground"><span aria-hidden="true">—</span><span class="sr-only">No reading</span></span>
      {:else}
        <!-- The track is visible on its own (also 0 % on a tinted row); the figure sits wholly inside
             the fill or wholly past its end, never across the edge (C-8). -->
        <span class="relative h-5 min-w-0 flex-1 overflow-hidden rounded bg-muted-foreground/15" role={tip ? undefined : "meter"} aria-label={tip ? undefined : `${cell?.label ?? column} usage`} aria-valuemin={tip ? undefined : 0} aria-valuemax={tip ? undefined : 100} aria-valuenow={tip ? undefined : clamped} aria-valuetext={tip ? undefined : `${used}%${reserveText ? `, ${reserveText}` : ""}`}>
          <span class={cn("absolute inset-y-0 left-0", tone)} style="width: {clamped}%"></span>
          <span
            class={cn("absolute inset-y-0 flex items-center whitespace-nowrap px-1.5 text-caption font-semibold tabular-nums", inside ? cn("left-0", onFill) : "text-foreground")}
            style={inside ? `width: ${clamped}%` : `left: ${clamped}%`}
            data-testid="usage-figure"
            data-inside={inside}
          >{figure}</span>
          {#if reserve}
            <!-- Where the operator's reserve begins; named in the meter's value text and the cell's label. -->
            <span class="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground/70" style="left: {100 - reserve}%" aria-hidden="true" data-testid="usage-reserve-tick"></span>
          {/if}
        </span>
      {/if}
    </span>
    {#if caption || staleCaption || limitText}
      <span class="text-caption text-muted-foreground">{#if cell?.label}<span class="max-sm:hidden">{cell.label}{#if rest || limitText || staleCaption}{" · "}{/if}</span>{/if}{rest}{#if limitText}{#if rest}{" · "}{/if}<span class={cn(!calm && "font-medium text-destructive")} data-testid="usage-limit">{limitText}</span>{/if}{#if (rest || limitText) && staleCaption}{" · "}{/if}{#if staleCaption}<span data-testid="usage-stale">{staleCaption}</span>{/if}</span>
    {/if}
  </span>
{/snippet}

<!-- A flex box, so the tooltip's inline-flex trigger is blockified: no line box under it, and a cell
     with a tooltip starts on the same line as one without (C-8). -->
<div class="flex w-full sm:w-44" data-testid="usage-cell">
  {#if tip}
    <InfoTip label={name} class="w-full">
      {@render body()}
      {#snippet content()}
        <div class="grid gap-1">
          {#if aged}<p>Last known reading{#if staleSince}, taken <Timestamp value={staleSince} />{/if}; it may be out of date.</p>{/if}
          {#each notes as note (note)}<p>{note}</p>{/each}
          {#if reserve}<p>Reserve: {reserve}% kept for your own use, from {100 - reserve}%; sessions move to other accounts before it.{#if cell?.reserveOf} It is released step by step before the weekly reset (configured: {cell.reserveOf}%).{/if}</p>{/if}
        </div>
      {/snippet}
    </InfoTip>
  {:else}
    {@render body()}
  {/if}
</div>
