<script lang="ts">
  /**
   * The steps of one Chatty run as a single recessive line (the StatusRun
   * pattern, INT-5/8): live while the run works, then "Looked up N things"
   * with the steps behind a disclosure. Labels are server-templated; a step
   * without one reads "Working…", never a tool name. While live, every step
   * that finished carries a check mark and the last line says what is
   * happening now: the step in progress while a tool runs, otherwise the phase.
   */
  import type { ChattyPhase } from "#lib/api/chatty.ts";
  import type { ActivityStep } from "./presentation";
  import { runSummary } from "./presentation";
  import Check from "@lucide/svelte/icons/check";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { TONE_ICON } from "./tones";
  const WarningIcon = TONE_ICON.warning;

  let { steps, live = false, phase = null }: { steps: ActivityStep[]; live?: boolean; phase?: ChattyPhase | null } = $props();
  let open = $state(false);
  const latest = $derived(steps.at(-1));
  const problems = $derived(steps.filter((s) => s.tone === "error").length);
  /** While a tool runs, the newest step is the one in progress; otherwise every step so far is done. */
  const inProgress = $derived(phase === "tool" && latest?.tone !== "error" ? latest : undefined);
  const done = $derived(inProgress ? steps.slice(0, -1) : steps);
  const ongoing = $derived(
    inProgress ? `${inProgress.label.replace(/…$/, "")}…`
    : phase === "queued" ? "Waiting for a free slot…"
    : phase === "tool" ? "Working…"
    : "Thinking…",
  );
</script>

<div class="chatty-activity my-2 min-w-0 text-body-sm">
  {#if live && latest}
    <!-- While working: finished steps first, each with its check mark, then what is happening now. -->
    {#if done.length}
      <ul class="mb-1 space-y-1 border-l pl-3" aria-label="Steps Chatty took">
        {#each done as step (step.id)}{@render row(step)}{/each}
      </ul>
    {/if}
    <p class="flex min-w-0 items-center gap-2 text-muted-foreground">
      <span class="chatty-pulse h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden="true"></span>
      <span class="min-w-0 break-words">{ongoing}</span>
    </p>
  {:else}
    <button type="button" class="chatty-element inline-flex max-w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-muted-foreground hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
      aria-expanded={open} onclick={() => (open = !open)}>
      <ChevronRight size={16} class="shrink-0 transition-transform {open ? 'rotate-90' : ''}" aria-hidden="true" />
      <span class="min-w-0 break-words">{runSummary(steps)}</span>
      {#if problems}<WarningIcon size={16} class="shrink-0 text-warning" aria-hidden="true" />{:else}<Check size={16} class="shrink-0 text-success" aria-hidden="true" />{/if}
    </button>
    {#if open}
      <ul class="mt-1 space-y-1 border-l pl-3" aria-label="Steps Chatty took">
        {#each steps as step (step.id)}{@render row(step)}{/each}
      </ul>
    {/if}
  {/if}
</div>

{#snippet row(step: ActivityStep)}
  <li class="flex min-w-0 items-start gap-2 {step.tone === 'error' ? 'text-warning' : 'text-muted-foreground'}">
    {#if step.tone === "error"}<WarningIcon size={14} class="mt-0.5 shrink-0" aria-hidden="true" /><span class="sr-only">Problem: </span>{:else}<Check size={14} class="mt-0.5 shrink-0 text-success" aria-hidden="true" />{/if}
    <span class="min-w-0 break-words">{step.label}</span>
  </li>
{/snippet}

<style>
  .chatty-pulse { animation: chatty-pulse 1.2s ease-in-out infinite; }
  @keyframes chatty-pulse { 50% { opacity: .3; } }
  @media (prefers-reduced-motion: reduce) { .chatty-pulse { animation: none; } }
</style>
