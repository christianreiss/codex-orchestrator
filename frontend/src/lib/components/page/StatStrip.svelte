<script lang="ts">
  /**
   * A single-line row of key numbers. Replaces rows of stat cards. Every item says what is known:
   * a figure, a state in words (`word`, set at body size, never as a figure), a placeholder while
   * pending, and "—" with the reason when it could not be read or this operator may not read it.
   * Unavailable is never 0 (INT-6, INT-7).
   */
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import Timestamp from "./Timestamp.svelte";
  import { cn } from "#lib/utils/cn.ts";

  export type Stat = {
    label: string;
    value?: string | number;
    tone?: "default" | "success" | "warning" | "danger";
    href?: string;
    hint?: string;
    /** `pending`: a placeholder; `error`: "—" plus "could not load"; `denied`: "No access". Default `ok`. */
    state?: "ok" | "pending" | "error" | "denied";
    /** A state in words instead of a figure ("Not configured"). */
    word?: string;
    /** The age of the figure's proof ("checked 4 min ago"), or `none` when nothing proved it yet. */
    since?: { lead: string; at: string | null; none: string };
    testId?: string;
  };
  let { items, label, testId, class: className }: { items: Stat[]; label?: string; testId?: string; class?: string } = $props();
  const tones = {
    default: "text-foreground",
    success: "text-success",
    warning: "text-warning",
    danger: "text-destructive",
  } as const;
</script>

<dl class={cn("flex flex-wrap gap-x-6 gap-y-1 border-y py-2", className)} aria-label={label} data-testid={testId}>
  {#each items as stat (stat.testId ?? stat.label)}
    {@const state = stat.state ?? "ok"}
    <div class="flex items-baseline gap-1.5" title={stat.hint} data-testid={stat.testId} data-state={state}>
      {#if state === "pending"}
        <dd class="order-1 self-center" role="status" aria-label={`Loading ${stat.label}`}><Skeleton class="h-5 w-10" /></dd>
      {:else if state === "error"}
        <dd class="order-1 text-lg font-semibold text-muted-foreground" data-testid="figure">—<span class="sr-only"> (could not load)</span></dd>
      {:else if state === "denied"}
        <dd class="order-1 text-body-sm font-medium" data-testid="state-word">No access</dd>
      {:else if stat.word !== undefined}
        <dd class={cn("order-1 text-body font-medium", tones[stat.tone ?? "default"])} data-testid="state-word">{stat.word}</dd>
      {:else if stat.href}
        <dd class="order-1"><a href={stat.href} class={cn("rounded whitespace-nowrap text-lg font-semibold tabular-nums outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-3 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center", tones[stat.tone ?? "default"])} data-testid="figure">{stat.value}</a></dd>
      {:else}
        <dd class={cn("order-1 whitespace-nowrap text-lg font-semibold tabular-nums", tones[stat.tone ?? "default"])} data-testid="figure">{stat.value}</dd>
      {/if}
      <dt class="order-2 text-body-sm text-muted-foreground">{#if stat.href && (state !== "ok" || stat.word !== undefined)}<a href={stat.href} class="rounded underline-offset-2 outline-hidden hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:-my-3 pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center">{stat.label}</a>{:else}{stat.label}{/if}{#if stat.since && state === "ok"}<span class="text-caption" data-testid="since">{" · "}{#if stat.since.at}{stat.since.lead} <Timestamp value={stat.since.at} compact />{:else}{stat.since.none}{/if}</span>{/if}</dt>
    </div>
  {/each}
</dl>
