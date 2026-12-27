<script lang="ts">
  import { Command as CommandPrimitive } from "bits-ui";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = CommandPrimitive.ListProps & { children?: Snippet };
  let { class: className, children, ...rest }: Props = $props();
</script>

<CommandPrimitive.List
  class={cn("max-h-[min(300px,var(--bits-popover-content-available-height,300px))] overflow-y-auto overflow-x-hidden", className)}
  tabindex={0}
  {...rest}
>
  <CommandPrimitive.Viewport class="p-1.5">
    {@render children?.()}
  </CommandPrimitive.Viewport>
</CommandPrimitive.List>
