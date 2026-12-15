<script lang="ts">
  /**
   * Live remote progress: the steps of work the console started that runs
   * elsewhere (a host, the server, an agent), advancing as the server reports
   * them. The step being worked on spins; reduced motion stills it.
   *
   * Accessible without colour: an ordered list named by `label`, the active
   * step marked `aria-current="step"`, every state also a word and a glyph
   * shape (check, spinner, cross, dash, dot), and a polite live region that
   * announces each step that moves, never the first render nor the arrival
   * of data (`ready`). Set `announce={false}` where many rows sit together
   * and one summary speaks for them.
   *
   * `compact` lays the steps out on one wrapping line, for a row per host.
   * The model and its rules live in `live-steps.ts`.
   */
  import Check from "@lucide/svelte/icons/check";
  import Circle from "@lucide/svelte/icons/circle";
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import Minus from "@lucide/svelte/icons/minus";
  import X from "@lucide/svelte/icons/x";
  import Timestamp from "./Timestamp.svelte";
  import { cn } from "#lib/utils/cn.ts";
  import { STEP_WORDS, stepAnnouncement, type LiveStep, type StepState } from "./live-steps.ts";

  type Props = {
    steps: LiveStep[];
    /** Accessible name of the list ("Install progress"). */
    label: string;
    compact?: boolean;
    /** Render the polite live region. Off where one summary speaks for many rows. */
    announce?: boolean;
    /** False while `steps` show a placeholder (the query is loading); changes until then are not announced. */
    ready?: boolean;
    class?: string;
  };
  let { steps, label, compact = false, announce = true, ready = true, class: className }: Props = $props();

  const MARKER: Record<StepState, string> = {
    done: "border-success/40 bg-success-muted text-success-muted-foreground",
    active: "border-primary/40 text-primary",
    failed: "border-destructive/40 bg-destructive-muted text-destructive-muted-foreground",
    skipped: "border-muted-foreground/30 text-muted-foreground",
    pending: "border-muted-foreground/30 text-muted-foreground/50",
  };

  // Not reactive: the steps last seen, and whether they were real data. The
  // render that first shows real data (mount, or `ready` turning true) only
  // sets this baseline, so loading never reads as progress.
  let previous: LiveStep[] | null = null;
  let armed = false;
  let message = $state("");
  $effect(() => {
    const next = steps.map((s) => ({ ...s }));
    const text = armed ? stepAnnouncement(previous, next) : "";
    previous = next;
    armed = ready;
    if (announce && text) message = text;
  });
</script>

{#snippet marker(state: StepState, size: string, glyph: string)}
  <span class={cn("flex shrink-0 items-center justify-center rounded-full border", size, MARKER[state])} aria-hidden="true">
    {#if state === "done"}
      <Check class={glyph} />
    {:else if state === "active"}
      <LoaderCircle class={cn(glyph, "animate-spin motion-reduce:animate-none")} />
    {:else if state === "failed"}
      <X class={glyph} />
    {:else if state === "skipped"}
      <Minus class={glyph} />
    {:else}
      <Circle class={compact ? "h-1.5 w-1.5" : "h-2 w-2"} />
    {/if}
  </span>
{/snippet}

{#if compact}
  <ol class={cn("flex flex-wrap items-center gap-x-3 gap-y-1 text-body-sm sm:gap-x-2", className)} aria-label={label}>
    {#each steps as step, i (step.id)}
      <li class="flex min-w-0 items-center gap-1.5" aria-current={step.state === "active" ? "step" : undefined}>
        <!-- The connector would dangle at a line start once a narrow row wraps, so it is a wide-screen cue only. -->
        {#if i > 0}<span class="hidden h-px w-3 shrink-0 bg-border sm:block" aria-hidden="true"></span>{/if}
        {@render marker(step.state, "h-4 w-4", "h-2.5 w-2.5")}
        <span class={cn(step.state === "pending" || step.state === "skipped" ? "text-muted-foreground" : "font-medium")}>
          {step.label}
          <span class="sr-only">({STEP_WORDS[step.state]})</span>
        </span>
        {#if step.at}<Timestamp value={step.at} class="text-caption text-muted-foreground" />{/if}
        {#if step.detail}<span class="text-muted-foreground">{step.detail}</span>{/if}
      </li>
    {/each}
  </ol>
{:else}
  <ol class={cn("space-y-0 rounded-md border p-3", className)} aria-label={label}>
    {#each steps as step (step.id)}
      {@const done = step.state === "done" || step.state === "failed"}
      {@const active = step.state === "active"}
      <li class="flex items-start gap-3 py-1.5" aria-current={active ? "step" : undefined}>
        {@render marker(step.state, "mt-0.5 h-5 w-5", "h-3 w-3")}
        <span class="min-w-0 flex-1">
          <span class={cn("block text-body", done ? "font-medium" : !active && "text-muted-foreground")}>
            {step.label}
            <span class="sr-only">({STEP_WORDS[step.state]})</span>
          </span>
          <span class="block text-body-sm text-muted-foreground">
            {#if step.at}<Timestamp value={step.at} />{/if}{#if step.at && step.detail}{" · "}{/if}{#if step.detail}{step.detail}{/if}
          </span>
        </span>
      </li>
    {/each}
  </ol>
{/if}
{#if announce}<p class="sr-only" aria-live="polite">{message}</p>{/if}
