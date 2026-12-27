<script lang="ts">
  import { Tooltip as TooltipPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = TooltipPrimitive.ContentProps;
  let { class: className, sideOffset = 4, collisionPadding = 8, ...rest }: Props = $props();
</script>

<TooltipPrimitive.Content
  role="tooltip"
  {sideOffset}
  {collisionPadding}
  class={cn(
    "z-50 overflow-hidden rounded-md bg-foreground px-2.5 py-1.5 text-body-sm font-medium text-background shadow-pop animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2",
    className,
  )}
  {...rest}
/>
