<script lang="ts" module>
  import type { SetupStep } from "#lib/api/setup.ts";

  export interface WizardStepMeta {
    id: SetupStep;
    label: string;
    mark: "done" | "skipped" | "visited" | null;
    reachable: boolean;
  }
</script>

<script lang="ts">
  /**
   * The frame of first-run setup, laid out like the console it leads to: the steps on the canvas at the
   * left, one question on the raised panel. On a phone the steps fold into one line with the progress.
   * The footer's button is the only commit; steps expose `submit()` or `persist()` for it. Which steps
   * are done or reachable is the page's business, by step id.
   */
  import { onMount, untrack, type Snippet } from "svelte";
  import { fly } from "svelte/transition";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Minus from "@lucide/svelte/icons/minus";
  import BrandMark from "#lib/components/brand/BrandMark.svelte";
  import MutationNotice from "#lib/components/feedback/MutationNotice.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";

  type Props = {
    /** Visible steps only, in order. */
    steps: WizardStepMeta[];
    current: SetupStep;
    title: string;
    description?: string;
    /** Locks the button; the reason stands beside it. */
    blockedReason?: string;
    /** Why the last press did not go through. */
    problem?: string | null;
    busy?: boolean;
    nextLabel: string;
    busyLabel: string;
    /** The step itself holds the next thing to do: its button is the filled one. */
    quiet?: boolean;
    skippable: boolean;
    onNavigate: (step: SetupStep) => void;
    onNext: () => void;
    onSkip: () => void;
    children: Snippet;
  };
  let { steps, current, title, description, blockedReason, problem = null, busy = false, nextLabel, busyLabel, quiet = false, skippable, onNavigate, onNext, onSkip, children }: Props = $props();

  const index = $derived(Math.max(0, steps.findIndex((step) => step.id === current)));
  const previous = $derived(steps[index - 1]);
  // Skip on the last step would do exactly what the primary button does.
  const last = $derived(index === steps.length - 1);

  /** Phone only: the step list under the progress line. */
  let listOpen = $state(false);
  let toggle = $state<HTMLButtonElement>();
  let pill = $state<HTMLElement>();
  let panel = $state<HTMLElement>();
  let heading = $state<HTMLElement>();
  let end = $state<HTMLElement>();
  let panelHeight = $state(0);
  let footerHeight = $state(0);
  /** With very large text the bar would cover the fields, so it only sticks while it stays small. */
  const sticks = $derived(footerHeight * 4 <= panelHeight);
  let covering = $state(false);
  onMount(() => {
    const seen = new IntersectionObserver(([entry]) => (covering = !entry!.isIntersecting), { root: panel });
    seen.observe(end!);
    return () => seen.disconnect();
  });

  // A new question starts at its top. The first field takes the focus where a keyboard is at hand, else the question.
  // By value: the props arrive as one spread, so `current` itself signals with every change of the button's words.
  const question = $derived(current);
  let first = true;
  $effect(() => {
    void question;
    untrack(() => {
      if (!panel) return;
      const field = matchMedia("(pointer: fine)").matches ? panel.querySelector<HTMLElement>("[data-first]") : null;
      if (first) field?.focus({ preventScroll: true });
      else {
        listOpen = false;
        panel.scrollTop = 0;
        (field ?? heading)?.focus({ preventScroll: true });
      }
      first = false;
    });
  });

  function closeList(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !listOpen) return;
    listOpen = false;
    toggle?.focus();
  }
</script>

<svelte:head><title>Set up {PRODUCT_NAME}</title></svelte:head>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="flex h-dvh min-h-0 w-full flex-col bg-canvas md:flex-row" onkeydown={closeList}>
  <div class="@container flex shrink-0 flex-col md:min-h-0 md:w-66 md:overflow-y-auto">
    <div class="flex min-h-14 shrink-0 items-center gap-1 px-3">
      <span class="grid h-9 w-9 shrink-0 place-items-center"><BrandMark class="h-7 w-7" /></span>
      <h1 class="min-w-0 flex-1 text-body font-semibold tracking-tight @max-[14rem]:sr-only">Set up {PRODUCT_NAME}</h1>
      <button bind:this={toggle} type="button" class="ml-auto flex min-h-9 shrink-0 items-center gap-1 rounded-md px-2 text-body-sm tabular-nums text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:hidden" aria-label="Step {index + 1} of {steps.length}: all steps" aria-expanded={listOpen} aria-controls="setup-steps" onclick={() => (listOpen = !listOpen)}>
        {index + 1} of {steps.length}<ChevronDown class={cn("h-4 w-4 transition-transform duration-operator", listOpen && "rotate-180")} aria-hidden="true" />
      </button>
    </div>
    <div class="mx-4 mb-3 h-1 shrink-0 overflow-hidden rounded-full bg-foreground/10 md:hidden" aria-hidden="true">
      <div class="h-full origin-left rounded-full bg-primary transition-transform duration-300 ease-operator" style:transform="scaleX({(index + 1) / steps.length})"></div>
    </div>
    <div class={cn("grid transition-[grid-template-rows] duration-200 ease-operator md:grid-rows-[1fr]", listOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]")}>
      <nav id="setup-steps" aria-label="Setup steps" class={cn("min-h-0 overflow-hidden transition-[visibility] duration-200", !listOpen && "max-md:invisible")}>
        <ol use:slideIndicator={{ active: "[aria-current]", mark: pill }} class="relative isolate space-y-px px-3 pb-3 max-md:max-h-[60dvh] max-md:overflow-y-auto md:pt-1">
          <span bind:this={pill} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-card opacity-0 shadow-panel transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
          {#each steps as step, i (step.id)}
            {@const active = step.id === current}
            {@const mark = active ? null : step.mark}
            <li>
              <button
                type="button"
                disabled={!step.reachable || busy}
                aria-current={active ? "step" : undefined}
                onclick={() => (active ? (listOpen = false) : onNavigate(step.id))}
                class={cn(
                  "flex min-h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-body outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active ? "font-semibold" : step.reachable ? "font-medium text-foreground/80 hover:bg-foreground/5 hover:text-foreground" : "cursor-default text-muted-foreground",
                )}
              >
                <span
                  class={cn(
                    "grid h-5 w-5 shrink-0 place-items-center rounded-full text-caption tabular-nums transition-colors duration-300",
                    active ? "bg-primary font-semibold text-primary-foreground" : mark === "done" ? "bg-primary/15 text-primary" : mark ? "bg-foreground/5 text-muted-foreground" : "text-muted-foreground ring-1 ring-inset ring-input/60",
                  )}
                  aria-hidden="true"
                >
                  {#if mark === "done" || mark === "visited"}<Check class="h-3 w-3" strokeWidth={3} />{:else if mark === "skipped"}<Minus class="h-3 w-3" />{:else}{i + 1}{/if}
                </span>
                <span class="min-w-0 flex-1">{step.label}</span>
                {#if mark === "skipped"}<span class="shrink-0 text-caption font-normal text-muted-foreground" aria-hidden="true">Skipped</span>{/if}
                {#if mark}<span class="sr-only">({mark})</span>{/if}
              </button>
            </li>
          {/each}
        </ol>
      </nav>
    </div>
  </div>

  <main bind:this={panel} bind:clientHeight={panelHeight} class="min-h-0 min-w-0 flex-1 scroll-pb-24 overflow-y-auto rounded-t-2xl bg-background shadow-panel md:my-2 md:mr-2 md:rounded-xl">
    <div class="mx-auto flex min-h-full w-full max-w-[40rem] flex-col px-[min(1.25rem,5vw)] pt-7 md:pt-[clamp(2rem,11dvh,7rem)]">
      <MutationNotice />
      {#key current}
        <section aria-labelledby="setup-heading" in:fly={{ y: 10, duration: motionMs(220) }}>
          <header class="mb-6 space-y-1">
            <h2 bind:this={heading} id="setup-heading" tabindex="-1" class="break-words text-h1 outline-hidden">{title}</h2>
            {#if description}<p class="text-body text-muted-foreground">{description}</p>{/if}
          </header>
          {@render children()}
        </section>
      {/key}
      <footer bind:offsetHeight={footerHeight} class={cn("z-10 -mx-1 mt-6 border-t border-transparent bg-background px-1 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-4 transition-[border-color] max-md:mt-auto", sticks && "sticky bottom-0", sticks && covering && "border-border")}>
        {#if problem}<p role="alert" class="mb-3 text-body-sm text-destructive [overflow-wrap:anywhere]">{problem}</p>{/if}
        <div class="flex flex-wrap items-center gap-2">
          {#if previous}<Button variant="ghost" size="lg" class="-ml-3 px-3" onclick={() => onNavigate(previous.id)} disabled={busy}>Back</Button>{/if}
          <div class="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-2">
            {#if blockedReason}<p id="setup-blocked" class="min-w-0 text-body-sm text-muted-foreground">{blockedReason}</p>{/if}
            {#if skippable && !last}<Button variant="ghost" size="lg" class="px-3" onclick={onSkip} disabled={busy}>Skip</Button>{/if}
            <Button size="lg" variant={quiet ? "outline" : "default"} onclick={onNext} disabled={Boolean(blockedReason) || busy} aria-describedby={blockedReason ? "setup-blocked" : undefined}>{busy ? busyLabel : nextLabel}</Button>
          </div>
        </div>
      </footer>
      <div bind:this={end} class="h-px shrink-0" aria-hidden="true"></div>
    </div>
  </main>
</div>
