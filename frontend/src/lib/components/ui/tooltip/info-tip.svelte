<script lang="ts">
  /**
   * A tooltip whose trigger is a real button: it opens on hover, on keyboard focus and, because
   * touch has no hover, on tap (a second tap or a tap elsewhere closes it). Use it for the
   * explanation behind a short visible value (a status badge, a meter). The trigger content must
   * carry the meaning on its own; the tooltip only explains it (ACC-1: never the only place an
   * essential instruction lives).
   */
  import { Tooltip as TooltipPrimitive } from "bits-ui";
  import type { Snippet } from "svelte";
  import Content from "./tooltip-content.svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    /** The visible trigger content. */
    children: Snippet;
    /** The explanation. */
    content: Snippet;
    /** Accessible name of the trigger when its content alone would not read well. */
    label?: string;
    class?: string;
    contentClass?: string;
    side?: "top" | "bottom" | "left" | "right";
  };
  let { children, content, label, class: className, contentClass, side = "top" }: Props = $props();

  let open = $state(false);
  let touch = false;
</script>

<TooltipPrimitive.Provider delayDuration={250}>
  <TooltipPrimitive.Root bind:open disableCloseOnTriggerClick>
    <TooltipPrimitive.Trigger
      type="button"
      aria-label={label}
      class={cn(
        "inline-flex min-h-6 max-w-full cursor-help items-center rounded-md text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
        className,
      )}
      onpointerdown={(event: PointerEvent) => { touch = event.pointerType !== "mouse"; }}
      onclick={() => { if (touch) open = !open; }}
    >
      {@render children()}
    </TooltipPrimitive.Trigger>
    <TooltipPrimitive.Portal>
      <Content {side} class={cn("max-w-xs rounded-lg bg-popover px-3 py-2.5 font-normal text-popover-foreground", contentClass)}>{@render content()}</Content>
    </TooltipPrimitive.Portal>
  </TooltipPrimitive.Root>
</TooltipPrimitive.Provider>
