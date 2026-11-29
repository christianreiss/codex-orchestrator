<script lang="ts">
  /**
   * One fixed-width usage cell of an account row (5-hour or Weekly): a bar, the percent right-aligned
   * and the reset as a caption. No reading is "—", never 0%. The bar keeps its level colour (ok,
   * warning, danger by percent) also for a stale reading: greying it read as "broken". Staleness is
   * only a muted "last known · 43 h ago" caption; the reading's time, the server's pace mark (weekly)
   * and any emulation note sit in the cell's tooltip, and the detail row repeats them.
   */
  import { readingAge, type UsageCell } from "./account-state";
  import { InfoTip } from "$lib/components/ui/tooltip";
  import Timestamp from "$lib/components/page/Timestamp.svelte";
  import { resetsIn } from "$lib/utils/format";
  import { cn } from "$lib/utils/cn";

  type Props = {
    cell: UsageCell | null;
    /** The column's name: "5-hour" or "Weekly". */
    column: string;
    /** Short form shown in front of the bar on phones, where the header is hidden. */
    short: string;
    accountName: string;
    /** When the reading was taken, if it is not current. */
    staleSince?: string | null;
    stale?: boolean;
    /** Further lines for the tooltip (pace mark, emulation note). */
    notes?: string[];
  };
  let { cell, column, short, accountName, staleSince = null, stale = false, notes = [] }: Props = $props();

  const used = $derived(cell && typeof cell.used === "number" && Number.isFinite(cell.used) ? cell.used : null);
  const clamped = $derived(used === null ? 0 : Math.min(100, Math.max(0, used)));
  const tone = $derived(used !== null && used >= 95 ? "bg-destructive" : used !== null && used >= 80 ? "bg-warning" : "bg-primary");
  const reset = $derived.by(() => {
    const when = resetsIn(cell?.reset ?? null);
    if (cell && cell.used !== null && !cell.reset) return "reset time unavailable";
    return when === "passed" ? "reset passed" : when ? `resets ${when}` : "";
  });
  const age = $derived(stale && used !== null ? readingAge(staleSince) : "");
  const caption = $derived([cell?.label, reset].filter(Boolean).join(" · "));
  const staleCaption = $derived(stale && used !== null ? (age ? `last known · ${age}` : "last known") : "");
  const tip = $derived(stale || notes.length > 0);
  const name = $derived(`${column}${cell?.label ? ` (${cell.label})` : ""} usage of ${accountName}: ${used === null ? "no reading" : `${Math.round(used)}%`}${reset ? `, ${reset}` : ""}${stale ? ", last known reading" : ""}`);
</script>

{#snippet body()}
  <span class="grid w-full gap-0.5">
    <span class="flex items-center gap-2">
      <span class="w-6 shrink-0 text-caption text-muted-foreground sm:hidden" aria-hidden="true">{short}</span>
      {#if used === null}
        <span class="flex-1 text-body-sm text-muted-foreground"><span aria-hidden="true">—</span><span class="sr-only">No reading</span></span>
      {:else}
        <span class="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted" role={tip ? undefined : "meter"} aria-label={tip ? undefined : `${cell?.label ?? column} usage`} aria-valuemin={tip ? undefined : 0} aria-valuemax={tip ? undefined : 100} aria-valuenow={tip ? undefined : clamped} aria-valuetext={tip ? undefined : `${used}%`}>
          <span class={cn("block h-full rounded-full", tone)} style="width: {clamped}%"></span>
        </span>
        <span class="w-10 shrink-0 text-right text-body-sm font-medium tabular-nums">{Math.round(used)}%</span>
      {/if}
    </span>
    {#if caption}<span class="text-caption text-muted-foreground sm:truncate max-sm:pl-8">{caption}</span>{/if}
    {#if staleCaption}<span class="text-caption text-muted-foreground sm:truncate max-sm:pl-8" data-testid="usage-stale">{staleCaption}</span>{/if}
  </span>
{/snippet}

<div class="w-full sm:w-32" data-testid="usage-cell">
  {#if tip}
    <InfoTip label={name} class="w-full">
      {@render body()}
      {#snippet content()}
        <div class="grid gap-1">
          {#if stale}<p>Last known reading{#if staleSince}, taken <Timestamp value={staleSince} />{/if}; it may be out of date.</p>{/if}
          {#each notes as note (note)}<p>{note}</p>{/each}
        </div>
      {/snippet}
    </InfoTip>
  {:else}
    {@render body()}
  {/if}
</div>
