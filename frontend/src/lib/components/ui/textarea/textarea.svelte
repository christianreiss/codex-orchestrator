<script lang="ts">
  import type { HTMLTextareaAttributes } from "svelte/elements";
  import { cn } from "#lib/utils/cn.ts";

  type Props = HTMLTextareaAttributes & { class?: string; value?: string | null };
  let { class: className, value = $bindable(), ...rest }: Props = $props();
</script>

<textarea
  class={cn(
    "flex min-h-[80px] w-full rounded-md border border-input bg-card px-3 py-2 text-base leading-relaxed ring-offset-background transition-[border-color,box-shadow,background-color] duration-150 placeholder:text-muted-foreground/75 hover:border-foreground/20 focus-visible:border-ring focus-visible:bg-card focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  bind:value
  {...rest}
></textarea>
