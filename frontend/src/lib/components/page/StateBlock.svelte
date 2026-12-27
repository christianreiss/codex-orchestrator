<script lang="ts">
  import { DangerIcon } from "#lib/verdict/tone-icons.ts";
  /**
   * The state of any list or panel that is not its content (DESIGN.md INT-7): loading, a failed
   * load, a failed refresh beside retained data (stale), no access, an empty collection, a filter
   * without matches and a switched-off module. One look, one wording: words and the next step, no picture.
   */
  import { untrack, type Snippet } from "svelte";
  import History from "@lucide/svelte/icons/history";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { accessDenied, accessDeniedText } from "#lib/api/access-denied.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { listSearch } from "./list-search.svelte.ts";
  import { showFailure } from "./shown-failures.svelte.ts";

  type Props = {
    state: "loading" | "error" | "stale" | "denied" | "empty" | "no-match" | "disabled";
    /**
     * `loading`: what is loading, the region's accessible name ("Loading quota policy").
     * `error`/`stale`: what failed ("Could not load the runs"); the reason follows from `cause`.
     * Otherwise the title; a search without a match names its word instead.
     */
    message?: string;
    /** `stale`: what is still shown (default: the last successful load). Otherwise the line under the title. */
    description?: string;
    onRetry?: () => void;
    /** The button reads "Retry"; this names it for a screen reader when a page holds several ("Retry Codex defaults"). */
    retryLabel?: string;
    /**
     * A retry or save is running: Retry stays in place and inert (aria-disabled, not `disabled`,
     * which would drop keyboard focus to the page).
     */
    busy?: boolean;
    /** `no-match`: offers "Clear filters" (INT-1). */
    onClearFilters?: () => void;
    rows?: number;
    /** `loading`: how many lines a row will have. */
    lines?: 1 | 2;
    /** Loading: the rows end with something at the right edge. */
    tail?: boolean;
    /** The safe next step: under an empty, denied or disabled title, or beside an error that cannot be retried. */
    action?: Snippet;
    /** For `denied`: the capability the account lacks, when known. */
    capability?: string | null;
    /** For `error`/`stale`: the failure itself. A 403 renders as `denied` instead, without Retry. */
    cause?: unknown;
  };
  let { state, message, description, onRetry, retryLabel = "Retry", busy = false, onClearFilters, rows = 4, lines = 1, tail = true, action, capability = null, cause }: Props = $props();

  const denial = $derived(state === "error" || state === "stale" ? accessDenied(cause) : null);
  const denied = $derived(state === "denied" || denial !== null);
  /** What failed, then why. A caller that left the reason out gets it added. */
  const failure = $derived.by(() => {
    const said = message ?? "Could not load this";
    const why = cause instanceof Error ? cause.message : "";
    return !why || said.includes(why) || /[.!?] \S/.test(said) ? said : `${said.replace(/[.:]$/, "")}: ${why}`;
  });
  const ended = $derived(/[.!?…]$/.test(failure) ? failure : `${failure}.`);
  const WIDTHS = ["w-56", "w-40", "w-48", "w-32"];
  /** Icon and message keep a readable width: with large text the button goes below them. */
  const WORDS = "flex min-w-0 flex-1 basis-32 items-center gap-3";
  $effect(() => { if (state === "error" && !denied && onRetry) return untrack(showFailure); });
</script>

{#if state === "loading"}
  <!-- Shaped like the rows that will replace it, so nothing jumps when they arrive. It appears after a moment: a fast answer shows no placeholder at all. -->
  <div class="animate-in fade-in-0 fill-mode-backwards delay-150 duration-300 divide-y" role="status" aria-label={message ?? "Loading"}>
    {#each Array(rows) as _, i (i)}<div class={cn("flex items-center gap-4", lines === 2 ? "h-15" : "h-11")}><div class="min-w-0 space-y-2"><Skeleton class={cn("h-3.5", WIDTHS[i % WIDTHS.length])} />{#if lines === 2}<Skeleton class="h-3 w-64 max-w-full" />{/if}</div>{#if tail}<Skeleton class="ml-auto h-3.5 w-16" />{/if}</div>{/each}
  </div>
{:else if denied}
  {@render words(denial ? "No access" : (message ?? "No access"), denial ? accessDeniedText(denial.capability ?? capability) : (description ?? accessDeniedText(capability)), action)}
{:else if state === "error"}
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-destructive-muted px-4 py-3 text-body text-destructive-muted-foreground" role="alert">
    <div class={WORDS}><DangerIcon class="h-4 w-4 shrink-0" /><span class="min-w-0">{failure}</span></div>
    {#if onRetry}{@render retry(onRetry)}{:else if action}{@render action()}{/if}
  </div>
{:else if state === "stale"}
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-muted px-4 py-2.5 text-body-sm text-muted-foreground" role="status">
    <div class={WORDS}><History class="h-4 w-4 shrink-0" /><p class="min-w-0">{#if message}<span>{ended}</span>{" "}{/if}<span>{description ?? "Showing the last successful load."}</span></p></div>
    {#if onRetry}{@render retry(onRetry)}{/if}
  </div>
{:else if state === "no-match"}
  {@render words(listSearch.term ? `Nothing matches “${listSearch.term}”` : (message ?? "No matches"), description ?? (listSearch.term ? "Try another word or clear the filters." : "Clear the filters to see the rest."), onClearFilters ? clearFilters : action)}
{:else if state === "disabled"}
  {@render words(message ?? "Turned off", description, action)}
{:else}
  {@render words(message ?? "Nothing here yet", description, action)}
{/if}

{#snippet words(title: string, line: string | undefined, next: Snippet | undefined)}
  <div class="flex flex-col items-center px-3 py-14 text-center">
    <!-- h2: an empty list often stands right under the page title. -->
    <h2 class="max-w-full break-words text-h3 text-foreground">{title}</h2>
    {#if line}<p class="mt-0.5 max-w-sm text-balance text-body-sm text-muted-foreground">{line}</p>{/if}
    {#if next}<div class="mt-3">{@render next()}</div>{/if}
  </div>
{/snippet}

{#snippet retry(run: () => void)}<Button size="sm" variant="outline" class="aria-disabled:opacity-50" aria-label={retryLabel === "Retry" ? undefined : retryLabel} aria-disabled={busy || undefined} onclick={() => { if (!busy) run(); }}>Retry</Button>{/snippet}
{#snippet clearFilters()}<Button variant="outline" onclick={onClearFilters}>Clear filters</Button>{/snippet}
