<script lang="ts">
  /**
   * The state of any list or panel that is not its content (DESIGN.md INT-7): loading, a failed
   * load, a failed refresh beside retained data (stale), no access, an empty collection, a filter
   * without matches and a switched-off module. One look, one wording.
   */
  import type { Component, Snippet } from "svelte";
  import AlertCircle from "@lucide/svelte/icons/circle-alert";
  import History from "@lucide/svelte/icons/history";
  import Lock from "@lucide/svelte/icons/lock";
  import PowerOff from "@lucide/svelte/icons/power-off";
  import SearchX from "@lucide/svelte/icons/search-x";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { EmptyState } from "#lib/components/ui/empty-state/index.ts";
  import { accessDenied, accessDeniedText } from "#lib/api/access-denied.ts";

  type Props = {
    state: "loading" | "error" | "stale" | "denied" | "empty" | "no-match" | "disabled";
    /**
     * `loading`: what is loading, the region's accessible name ("Loading quota policy").
     * `error`/`stale`: what failed. Otherwise the title.
     */
    message?: string;
    /** `stale`: what is still shown (default: the last successful load). Otherwise the line under the title. */
    description?: string;
    icon?: Component;
    onRetry?: () => void;
    /** Names the retried object when a page holds several ("Retry Codex defaults"). */
    retryLabel?: string;
    /**
     * A retry or save is running: Retry stays in place and inert (aria-disabled, not `disabled`,
     * which would drop keyboard focus to the page).
     */
    busy?: boolean;
    /** `no-match`: offers "Clear filters" (INT-1). */
    onClearFilters?: () => void;
    rows?: number;
    /** The safe next step: under an empty, denied or disabled title, or beside an error that cannot be retried. */
    action?: Snippet;
    /** For `denied`: the capability the account lacks, when known. */
    capability?: string | null;
    /** For `error`/`stale`: the failure itself. A 403 renders as `denied` instead, without Retry. */
    cause?: unknown;
  };
  let { state, message, description, icon, onRetry, retryLabel = "Retry", busy = false, onClearFilters, rows = 4, action, capability = null, cause }: Props = $props();

  const denial = $derived(state === "error" || state === "stale" ? accessDenied(cause) : null);
  const denied = $derived(state === "denied" || denial !== null);
</script>

{#if state === "loading"}
  <div class="space-y-2" role="status" aria-label={message ?? "Loading"}>
    {#each Array(rows) as _, i (i)}<Skeleton class="h-9 w-full" />{/each}
  </div>
{:else if denied}
  <EmptyState
    icon={icon ?? Lock}
    title={denial ? "No access" : (message ?? "No access")}
    description={denial ? accessDeniedText(denial.capability) : (description ?? accessDeniedText(capability))}
    {action}
    size="sm"
    class="py-8"
  />
{:else if state === "error"}
  <div class="flex items-center gap-3 rounded-md border border-destructive/40 bg-destructive-muted px-3 py-2 text-body-sm text-destructive-muted-foreground" role="alert">
    <AlertCircle class="h-4 w-4 shrink-0" />
    <span class="min-w-0 flex-1">{message ?? "Could not load this."}</span>
    {#if onRetry}{@render retry(onRetry)}{:else if action}{@render action()}{/if}
  </div>
{:else if state === "stale"}
  <div class="flex items-center gap-3 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground" role="status">
    <History class="h-4 w-4 shrink-0" />
    <p class="min-w-0 flex-1">{#if message}<span>{message}</span> {/if}<span>{description ?? "Showing the last successful load."}</span></p>
    {#if onRetry}{@render retry(onRetry)}{/if}
  </div>
{:else if state === "no-match"}
  <EmptyState icon={icon ?? SearchX} title={message ?? "No matches"} description={description ?? "Try a different search or clear the filters."} action={onClearFilters ? clearFilters : action} size="sm" class="py-8" />
{:else if state === "disabled"}
  <EmptyState icon={icon ?? PowerOff} title={message ?? "Turned off"} {description} {action} size="sm" class="py-8" />
{:else}
  <EmptyState {icon} title={message ?? "Nothing here yet"} {description} {action} size="sm" class="py-8" />
{/if}

{#snippet retry(run: () => void)}<Button size="sm" variant="outline" class="aria-disabled:opacity-50" aria-disabled={busy || undefined} onclick={() => { if (!busy) run(); }}>{retryLabel}</Button>{/snippet}
{#snippet clearFilters()}<Button variant="outline" onclick={onClearFilters}>Clear filters</Button>{/snippet}
