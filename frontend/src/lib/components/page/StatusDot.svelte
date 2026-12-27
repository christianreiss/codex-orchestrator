<script lang="ts">
  /**
   * The state of one thing as a small mark before its name. The words beside it carry the meaning, so
   * the mark is decorative: filled = there, hollow = not there, a dot in a soft ring = `working`, amber and
   * red are for what the operator has to act on.
   */
  import { cn } from "#lib/utils/cn.ts";
  type State = "working" | "on" | "off" | "waiting" | "attention" | "failed";
  let { state, class: className }: { state: State; class?: string } = $props();
  const LOOK: Record<Exclude<State, "working">, string> = {
    on: "bg-live",
    off: "border-[1.5px] border-input",
    waiting: "border-[1.5px] border-dashed border-muted-foreground/80",
    attention: "bg-attention-mark",
    failed: "bg-destructive",
  };
</script>

{#if state === "working"}<span class={cn("live-dot h-2 w-2", className)} data-status={state} aria-hidden="true"></span>
{:else}<span class={cn("inline-block h-2 w-2 shrink-0 rounded-full transition-colors duration-300", LOOK[state], className)} data-status={state} aria-hidden="true"></span>{/if}
