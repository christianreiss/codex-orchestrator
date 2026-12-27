<script lang="ts">
  /**
   * An action that is only an icon: a quiet square button whose name appears as a tooltip on hover and
   * focus. `label` is its accessible name; `tip` replaces the tooltip's words when there is more to say.
   * With a `blocked` reason the button does nothing but stays reachable, and its tooltip says why.
   */
  import type { Snippet } from "svelte";
  import { Tooltip as TooltipPrimitive } from "bits-ui";
  import { buttonVariants } from "#lib/components/ui/button/index.ts";
  import TooltipContent from "#lib/components/ui/tooltip/tooltip-content.svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = {
    label: string;
    children: Snippet;
    tip?: Snippet;
    href?: string;
    onclick?: (event: MouseEvent) => void;
    disabled?: boolean;
    blocked?: string;
    variant?: "ghost" | "outline";
    size?: "icon" | "sm";
    side?: "top" | "bottom" | "left" | "right";
    class?: string;
  };
  let { label, children, tip, href, onclick, disabled = false, blocked, variant = "ghost", size = "icon", side = "bottom", class: className }: Props = $props();
  const look = $derived(cn(buttonVariants({ variant, size: "icon" }), "text-muted-foreground hover:text-foreground [&_svg]:h-4 [&_svg]:w-4 pointer-coarse:h-11 pointer-coarse:w-11", size === "sm" && "h-8 w-8", className));
</script>

<TooltipPrimitive.Provider delayDuration={400}>
  <TooltipPrimitive.Root>
    <TooltipPrimitive.Trigger>
      {#snippet child({ props })}
        {#if href}<a {...props} {href} class={look} aria-label={label}>{@render children()}</a>
        {:else}<button {...props} type="button" class={cn(look, blocked && "cursor-not-allowed opacity-50")} aria-label={blocked ? `${label}: ${blocked}` : label} aria-disabled={blocked ? true : undefined} {disabled} onclick={(event) => { (props.onclick as ((e: MouseEvent) => void) | undefined)?.(event); if (!blocked) onclick?.(event); }}>{@render children()}</button>{/if}
      {/snippet}
    </TooltipPrimitive.Trigger>
    <TooltipPrimitive.Portal><TooltipContent {side}>{#if blocked}{label}: {blocked}{:else if tip}{@render tip()}{:else}{label}{/if}</TooltipContent></TooltipPrimitive.Portal>
  </TooltipPrimitive.Root>
</TooltipPrimitive.Provider>
