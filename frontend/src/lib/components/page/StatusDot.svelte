<script lang="ts">
  /**
   * The state of one thing as a small mark before its name. The words beside it carry the meaning, so
   * the mark is decorative: filled = there, hollow = not there, a dot in a soft ring = `working`, amber and
   * red are for what the operator has to act on. `progress` turns as long as somebody is at it, for the few
   * lists whose first question is what is being worked on (Plans); reduced motion stills it.
   */
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  import { cn } from "#lib/utils/cn.ts";
  type State = "working" | "progress" | "on" | "off" | "waiting" | "attention" | "failed";
  let { state, class: className }: { state: State; class?: string } = $props();
  const LOOK: Record<Exclude<State, "working" | "progress">, string> = {
    on: "bg-live",
    off: "border-[1.5px] border-input",
    waiting: "border-[1.5px] border-dashed border-muted-foreground/80",
    attention: "bg-attention-mark",
    failed: "bg-destructive",
  };
</script>

{#if state === "working"}<span class={cn("live-dot h-2 w-2", className)} data-status={state} aria-hidden="true"></span>
{:else if state === "progress"}<LoaderCircle class={cn("h-3.5 w-3.5 shrink-0 self-center text-live animate-spin motion-reduce:animate-none", className)} strokeWidth={2.5} data-status={state} aria-hidden="true" />
{:else}<span class={cn("inline-block h-2 w-2 shrink-0 rounded-full transition-colors duration-300", LOOK[state], className)} data-status={state} aria-hidden="true"></span>{/if}
