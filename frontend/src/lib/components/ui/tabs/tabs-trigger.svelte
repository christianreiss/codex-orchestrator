<script lang="ts">
  import { Tabs as TabsPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";

  type Props = TabsPrimitive.TriggerProps;
  let { class: className, ...rest }: Props = $props();
</script>

<TabsPrimitive.Trigger
  class={cn(
    "inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-t-md px-3 text-body font-medium transition-colors duration-operator hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[state=active]:text-foreground",
    className,
  )}
  {...rest}
/>
