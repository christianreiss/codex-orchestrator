<script lang="ts">
  import { Tabs as TabsPrimitive } from "bits-ui";
  import { cn } from "#lib/utils/cn.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";

  /** Tabs inside one page. They look like `TabNav`, whose tabs are addresses: one look for "another kind of content". */
  type Props = TabsPrimitive.ListProps;
  let { class: className, children, ...rest }: Props = $props();
  let mark = $state<HTMLElement>();
</script>

<TabsPrimitive.List {...rest}>
  {#snippet child({ props })}
    <!-- The hairline belongs to the frame, so it stays whole while the tabs scroll. -->
    <div class="relative isolate min-w-0 max-w-full after:absolute after:inset-x-0 after:bottom-0 after:-z-10 after:h-px after:bg-border">
      <div
        {...props}
        class={cn("relative isolate -mx-3 flex min-w-0 overflow-x-auto text-muted-foreground [scrollbar-width:none]", className)}
        use:slideIndicator={{ active: '[role="tab"][data-state="active"]', mark }}
      >
        <span bind:this={mark} aria-hidden="true" class="pointer-events-none absolute left-0 top-0 -z-10 opacity-0 transition-[transform,width,height,opacity] duration-200 ease-operator after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:rounded-full after:bg-primary"></span>
        {@render children?.()}
      </div>
    </div>
  {/snippet}
</TabsPrimitive.List>
