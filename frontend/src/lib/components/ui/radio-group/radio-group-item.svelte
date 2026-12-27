<script lang="ts">
  import { RadioGroup as RadioGroupPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = RadioGroupPrimitive.ItemProps;
  let { class: className, ...rest }: Props = $props();
</script>

<!-- The button is only the target, which grows on a touch screen; the circle is drawn inside it and keeps its size. -->
<RadioGroupPrimitive.Item
  class={cn(
    "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ring-offset-background focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
    className,
  )}
  {...rest}
>
  {#snippet children({ checked })}
    <span aria-hidden="true" class={cn("pointer-events-none grid h-[1.125rem] w-[1.125rem] shrink-0 place-items-center rounded-full border border-input bg-background transition-colors duration-operator", checked && "border-primary")}>
      {#if checked}<span class="h-2.5 w-2.5 animate-in rounded-full bg-primary zoom-in-50 duration-150"></span>{/if}
    </span>
  {/snippet}
</RadioGroupPrimitive.Item>
