<script lang="ts">
  import type { HTMLInputAttributes } from "svelte/elements";
  import { cn } from "#lib/utils/cn.ts";

  type Props = HTMLInputAttributes & { class?: string; value?: string | number | null; ref?: HTMLInputElement | null };
  let { class: className, value = $bindable(), ref = $bindable(null), ...rest }: Props = $props();
</script>

<!-- A wrong value stays red in focus: border, ring and halo all read --ring. -->
<input
  bind:this={ref}
  class={cn(
    "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1.5 text-body transition-[border-color,box-shadow] duration-operator file:border-0 file:bg-transparent file:text-body file:font-medium placeholder:text-muted-foreground/85 hover:border-foreground/40 focus-visible:border-ring focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:shadow-focus aria-invalid:border-destructive aria-invalid:[--ring:var(--destructive)] disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  bind:value
  {...rest}
/>
