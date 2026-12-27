<script lang="ts">
  /**
   * The side sheet of the Access pages: what it is about, its content, and its buttons always in reach
   * at the bottom. With `onsubmit` the sheet is one form: a field that is wrong after it was sent gets the focus.
   */
  import type { Snippet } from "svelte";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";

  type Props = {
    open: boolean;
    /** Every way out asks here: Escape, the X, a click outside, Cancel. */
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: string;
    /** The line under the title when it holds more than words. */
    about?: Snippet;
    /** Before the title: an avatar, a logo. */
    leading?: Snippet;
    width?: "md" | "lg" | "xl";
    onsubmit?: () => void;
    footer?: Snippet;
    children: Snippet;
    testId?: string;
  };
  let { open, onOpenChange, title, description, about, leading, width = "md", onsubmit, footer, children, testId }: Props = $props();
  const WIDTH = { md: "sm:max-w-md", lg: "sm:max-w-xl", xl: "sm:max-w-3xl" } as const;
</script>

<Sheet.Root bind:open={() => open, onOpenChange}>
  <Sheet.Content side="right" class={cn("flex w-full flex-col gap-0 scroll-pb-24", WIDTH[width])} data-testid={testId}>
    <Sheet.Header class="flex-row items-center gap-3 space-y-0">
      {@render leading?.()}
      <div class="min-w-0">
        <Sheet.Title class="[overflow-wrap:anywhere]">{title}</Sheet.Title>
        {#if about || description}<Sheet.Description class="text-body-sm">{#if about}{@render about()}{:else}{description}{/if}</Sheet.Description>{/if}
      </div>
    </Sheet.Header>
    <svelte:element this={onsubmit ? "form" : "div"} class="flex min-w-0 flex-1 flex-col" novalidate={onsubmit ? true : undefined} role={onsubmit ? undefined : "presentation"} onsubmit={(event: SubmitEvent) => { event.preventDefault(); onsubmit?.(); void focusInvalid(event.currentTarget as HTMLElement); }}>
      <div class={cn("min-w-0 flex-1 space-y-5 pt-4", footer && "pb-6")}>{@render children()}</div>
      {#if footer}<Sheet.Footer>{@render footer()}</Sheet.Footer>{/if}
    </svelte:element>
  </Sheet.Content>
</Sheet.Root>
