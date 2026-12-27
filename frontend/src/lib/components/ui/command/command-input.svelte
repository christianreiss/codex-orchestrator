<script lang="ts">
  import { Command as CommandPrimitive } from "bits-ui";
  import Search from "@lucide/svelte/icons/search";
  import { cn } from "#lib/utils/cn.ts";

  type Props = CommandPrimitive.InputProps;
  let { class: className, ...rest }: Props = $props();
</script>

<div class="flex items-center border-b px-4 focus-within:border-ring" data-cmdk-input-wrapper="">
  <Search class="mr-2.5 h-4 w-4 shrink-0 opacity-50" />
  <CommandPrimitive.Input
    class={cn(
      "flex h-13 w-full rounded-lg bg-transparent py-3 text-body-lg outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50", // slop-ok: the wrapper draws the focus line
      className,
    )}
    {...rest}
  />
</div>
