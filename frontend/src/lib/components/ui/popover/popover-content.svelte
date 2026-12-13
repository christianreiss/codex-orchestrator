<script lang="ts">
  import { Popover as PopoverPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = PopoverPrimitive.ContentProps;
  let { class: className, sideOffset = 4, ...rest }: Props = $props();
</script>

<PopoverPrimitive.Portal>
  <PopoverPrimitive.Content
    {sideOffset}
    class={cn(
      "z-50 max-h-[var(--bits-popover-content-available-height)] w-72 overflow-y-auto rounded-lg border border-border/80 bg-popover p-4 text-popover-foreground shadow-pop outline-hidden data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2", // slop-ok: container takes programmatic focus; its controls show focus-visible
      className,
    )}
    {...rest}
  />
</PopoverPrimitive.Portal>
