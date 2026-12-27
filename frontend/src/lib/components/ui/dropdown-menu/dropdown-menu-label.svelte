<script lang="ts">
  import { DropdownMenu as DropdownMenuPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = DropdownMenuPrimitive.GroupHeadingProps & { inset?: boolean };
  let { class: className, inset, ...rest }: Props = $props();
</script>

<DropdownMenuPrimitive.GroupHeading
  class={cn("px-2.5 py-1.5 text-caption font-medium text-muted-foreground", inset && "pl-8", className)}
  {...rest}
/>
