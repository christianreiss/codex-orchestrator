<script lang="ts">
  /**
   * What Chatty did for one request, as one quiet line: live while it works, afterwards "Looked up 2 things"
   * with the steps behind it. The server words every step; one without words reads "Working…", never a tool name.
   */
  import { slide } from "svelte/transition";
  import type { ChattyPhase } from "#lib/api/chatty.ts";
  import { StatusDot } from "#lib/components/page/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { runSummary, type ActivityStep } from "./presentation";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import X from "@lucide/svelte/icons/x";

  let { steps, live = false, phase = null }: { steps: ActivityStep[]; live?: boolean; phase?: ChattyPhase | null } = $props();
  let open = $state(false);
  const latest = $derived(steps.at(-1));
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

<div class="chatty-activity min-w-0 text-body-sm text-muted-foreground">
  {#if live && latest}
    {#if done.length}{@render list(done)}{/if}
    <p class="flex min-w-0 items-center gap-2 py-0.5"><span class="grid w-4 shrink-0 place-items-center"><StatusDot state="working" /></span><span class="min-w-0 break-words">{ongoing}</span></p>
  {:else}
    <button type="button" class="-ml-2 inline-flex min-h-7 max-w-[calc(100%+0.5rem)] items-center gap-1 rounded-md px-2 text-left outline-hidden transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={open} onclick={() => (open = !open)}>
      <span class="min-w-0 break-words">{runSummary(steps)}</span><ChevronDown class={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200", open && "rotate-180")} aria-hidden="true" />
    </button>
    {#if open}<div transition:slide={{ duration: motionMs(180) }}>{@render list(steps)}</div>{/if}
  {/if}
</div>

{#snippet list(shown: ActivityStep[])}
  <ul aria-label="Steps Chatty took">
    {#each shown as step (step.id)}
      <li class="flex min-w-0 items-start gap-2 py-0.5">
        <span class="grid h-[1.25em] w-4 shrink-0 place-items-center">{#if step.tone === "error"}<X class="h-3.5 w-3.5 text-foreground" aria-hidden="true" />{:else}<Check class="h-3.5 w-3.5" aria-hidden="true" />{/if}</span>
        <span class={cn("min-w-0 break-words", step.tone === "error" && "text-foreground")}>{#if step.tone === "error"}<span class="sr-only">Problem: </span>{/if}{step.label}</span>
      </li>
    {/each}
  </ul>
{/snippet}
