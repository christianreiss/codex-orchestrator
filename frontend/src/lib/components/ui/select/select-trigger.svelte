<script lang="ts">
  import { Select as SelectPrimitive } from "bits-ui";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = SelectPrimitive.TriggerProps & { children?: Snippet };
  let { class: className, children, ...rest }: Props = $props();
</script>

<SelectPrimitive.Trigger
  class={cn(
    "group flex h-9 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-1.5 text-body transition-[border-color,box-shadow] duration-operator placeholder:text-muted-foreground data-[state=open]:border-ring hover:border-foreground/40 focus-visible:border-ring focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:shadow-focus aria-invalid:border-destructive aria-invalid:[--ring:var(--destructive)] disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  {...rest}
>
  {@render children?.()}
  <ChevronDown class="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-operator group-data-[state=open]:rotate-180" />
</SelectPrimitive.Trigger>
