<script lang="ts">
  import { Select as SelectPrimitive } from "bits-ui";
  import Check from "@lucide/svelte/icons/check";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = SelectPrimitive.ItemProps & { children?: Snippet };
  let { class: className, children, label, value, disabled, ...rest }: Props = $props();
</script>

<SelectPrimitive.Item
  {value}
  {label}
  {disabled}
  aria-disabled={disabled ? "true" : undefined}
  class={cn(
    "group relative flex min-h-8 w-full cursor-default select-none items-center rounded-md py-1.5 pl-2.5 pr-8 text-body outline-hidden focus:bg-secondary data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-secondary data-[selected]:font-medium",
    className,
  )}
  {...rest}
>
  <span
    class="absolute right-2 flex h-4 w-4 items-center justify-center text-primary"
  >
    <Check class="hidden h-4 w-4 group-data-[selected]:block" />
  </span>
  {#if children}{@render children()}{:else}{label ?? value}{/if}
</SelectPrimitive.Item>
