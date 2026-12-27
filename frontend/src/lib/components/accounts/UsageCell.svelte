<script lang="ts">
  /**
   * One quota window of an account: the percent in front, when it comes back at the other end, a thin
   * bar under both. The tick is where the period stands today, the darker end the operator's reserve.
   * The bar warns by consequence: `calm` while another account of the engine has room, whatever its
   * level. No reading is a dash, never 0%.
   */
  import type { ProviderAccount } from "#lib/api/accounts.ts";
  import Timestamp from "#lib/components/page/Timestamp.svelte";
  import { periodElapsedPercent } from "#lib/utils/format.ts";
  import { cn } from "#lib/utils/cn.ts";
  import type { AccountFacts } from "./account-facts";
  import { readingAge, usageLevel, windowFull } from "./account-state";

  type Props = {
    account: ProviderAccount;
    facts: AccountFacts;
    window: "short" | "long";
    /** Another account of the engine has room. */
    calm?: boolean;
    /** The window's name stands above the bar: in the sheet always, in the list only where the column names are hidden. */
    labelled?: "always" | "phone";
  };
  let { account, facts, window, calm = false, labelled = "phone" }: Props = $props();

  const column = $derived(window === "short" ? "5-hour" : "Weekly");
  const cell = $derived(facts.cells[window]);
  /** The window's own name where it is not the column's: "Monthly", "Period", "Emulated 8h". */
  const own = $derived(cell?.label ?? null);
  const used = $derived(cell && typeof cell.used === "number" && Number.isFinite(cell.used) ? cell.used : null);
  const fill = $derived(used === null ? 0 : Math.min(100, Math.max(0, used)));
  const quiet = $derived(calm && !facts.limitWarns);
  const level = $derived(quiet ? "ok" : usageLevel(used));

  const resetAt = $derived(cell?.reset ? Date.parse(cell.reset) : NaN);
  const passed = $derived(Number.isFinite(resetAt) && resetAt <= Date.now());
  const refused = $derived(facts.refused?.window === window ? facts.refused.until : null);
  // An emulated window that is stale blocks nothing: work continues past 100%.
  const allowed = $derived(window === "short" && account.quota_snapshot?.short?.source === "emulated" && account.quota_snapshot.short.status === "stale");
  const atLimit = $derived(!!refused || (windowFull(used) && !facts.stale && !allowed));
  // The provider's refusal is newer than the reading it replaces, so that one's age is not said.
  const aged = $derived(facts.stale && !refused && used !== null);
  const backAt = $derived(refused ?? (Number.isFinite(resetAt) && !passed ? cell!.reset : null));

  const tail = $derived(atLimit || !!backAt || passed || used !== null);

  const reserve = $derived(cell?.reserve && cell.reserve > 0 ? Math.min(100, cell.reserve) : 0);
  const elapsed = $derived(
    used === null || !cell?.reset || cell.label?.startsWith("Emulated") ? null
      : periodElapsedPercent(cell.reset, window === "short" ? { limitSeconds: account.usage.short_limit_seconds ?? 18_000 } : { startsAt: account.usage.current_window?.starts_at, limitSeconds: account.usage.weekly_limit_seconds ?? (cell.label ? null : 604_800) }),
  );
  const early = $derived(facts.early.has(window));
  // Under a column's name the own name comes first; where the label stands above the bar, that already says it.
  const words = $derived([
    ...(own && labelled === "phone" ? [{ text: own, desk: true }] : []),
    ...(early ? [{ text: "reset early" }] : []),
    ...(aged ? [{ text: `read ${readingAge(account.usage.fetched_at) || "earlier"}`, testId: "usage-stale" }] : []),
  ] as Array<{ text: string; desk?: boolean; testId?: string }>);
  const spoken = $derived([
    used === null ? "" : `${Math.round(used)}% used`,
    refused ? "at limit: the provider refused a turn" : "",
    aged ? "last known reading" : "",
    elapsed === null ? "" : `${Math.round(elapsed)}% of the period elapsed`,
    reserve ? `${reserve}% reserved for your own use from ${100 - reserve}%` : "",
  ].filter(Boolean).join(", "));
</script>

<!-- The sheet has the room for the exact time beside the relative one. -->
{#snippet exact()}{#if labelled === "always" && backAt}{" · "}<Timestamp value={backAt} absolute class="whitespace-nowrap" />{/if}{/snippet}

<!-- Large text: what does not fit beside the percent goes below it. -->
<div class="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3" data-testid="usage-cell" data-window={window}>
  <span class="flex items-baseline gap-2">
    <span class={cn("whitespace-nowrap text-caption text-muted-foreground", labelled === "phone" && "sm:hidden")} data-testid="usage-window">{own ?? column}</span>
    {#if used === null}<span class="text-body text-muted-foreground"><span aria-hidden="true">—</span><span class="sr-only">No reading</span></span>
    {:else}<span class="text-body font-semibold tabular-nums" data-testid="usage-figure">{Math.round(used)}%</span>{/if}
  </span>
  <span class="ml-auto flex min-w-0 flex-wrap items-baseline justify-end gap-x-1.5 text-right text-caption text-muted-foreground">
    {#each words as word, i (word.text)}<span class={cn(word.desk && "max-sm:hidden")} data-testid={word.testId}>{word.text}</span>{#if i < words.length - 1 || tail}<span class={cn(word.desk && "max-sm:hidden")}>{" · "}</span>{/if}{/each}
    {#if atLimit}<span class={cn("whitespace-nowrap", !quiet && "font-medium text-destructive")} data-testid="usage-limit">{#if backAt}back{" "}<Timestamp value={backAt} compact />{:else}At limit{/if}</span>{@render exact()}
    {:else if backAt}<span class="whitespace-nowrap"><span class={cn(labelled === "phone" && "sm:sr-only")}>resets{" "}</span><Timestamp value={backAt} compact /></span>{@render exact()}
    {:else if passed}<span>reset passed</span>
    {:else if used !== null}<span>no reset time</span>{/if}
  </span>
  {#if used !== null}
    <span class="relative mt-1.5 block w-full" role="meter" aria-label={`${own && window === "short" ? `${column} (${own})` : own ?? column} usage of ${facts.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fill)} aria-valuetext={spoken} title={spoken}>
      <span class="relative block h-1.5 overflow-hidden rounded-full bg-muted-foreground/15">
        {#if reserve}<span class="absolute inset-y-0 right-0 border-l-2 border-background bg-muted-foreground/35" style="width: {reserve}%" data-testid="usage-reserve"></span>{/if}
        <span class={cn("absolute inset-y-0 left-0 rounded-full transition-[width] duration-300", level === "critical" ? "bg-destructive" : level === "warn" ? "bg-warning" : "bg-primary")} style="width: {fill}%" data-testid="usage-fill" data-level={level}></span>
      </span>
      {#if elapsed !== null}<span class="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-1 ring-background" style="left: {elapsed}%" aria-hidden="true" data-testid="usage-elapsed"></span>{/if}
    </span>
  {/if}
</div>
