<script lang="ts">
  import { DropdownMenu as DropdownMenuPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = DropdownMenuPrimitive.ItemProps & { inset?: boolean };
  let { class: className, inset, ...rest }: Props = $props();
</script>

<DropdownMenuPrimitive.Item
  class={cn(
    "relative flex min-h-8 cursor-default select-none items-center gap-2.5 rounded-md px-2.5 py-1.5 text-body outline-hidden transition-colors focus:bg-secondary data-[highlighted]:bg-secondary data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0 [&>svg:first-child]:text-muted-foreground",
    inset && "pl-8",
    className,
  )}
  {...rest}
/>
