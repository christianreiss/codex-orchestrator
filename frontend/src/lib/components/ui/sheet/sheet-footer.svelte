<script lang="ts">
  /** The sheet's actions, always in view at its lower edge while the content scrolls. In a `flex flex-col` sheet it sits at the bottom. */
  import type { HTMLAttributes } from "svelte/elements";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  type Props = HTMLAttributes<HTMLDivElement> & { class?: string; children?: Snippet };
  let { class: className, children, ...rest }: Props = $props();
</script>

<div class={cn("sticky -bottom-5 z-10 -mx-5 -mb-5 mt-auto flex flex-wrap items-center justify-end gap-2 border-t bg-popover px-5 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 sm:-bottom-6 sm:-mx-6 sm:-mb-6 sm:px-6", className)} {...rest}>
  {@render children?.()}
</div>
