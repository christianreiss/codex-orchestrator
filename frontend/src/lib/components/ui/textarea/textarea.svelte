<script lang="ts">
  import type { HTMLTextareaAttributes } from "svelte/elements";
  import { cn } from "#lib/utils/cn.ts";

  type Props = HTMLTextareaAttributes & { class?: string; value?: string | null };
  let { class: className, value = $bindable(), ...rest }: Props = $props();
</script>

<textarea
  class={cn(
    "flex min-h-20 w-full rounded-md border border-input bg-background px-3 py-2 text-body leading-relaxed transition-[border-color,box-shadow] duration-operator placeholder:text-muted-foreground/85 hover:border-foreground/40 focus-visible:border-ring focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:shadow-focus aria-invalid:border-destructive aria-invalid:[--ring:var(--destructive)] disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  bind:value
  {...rest}
></textarea>
