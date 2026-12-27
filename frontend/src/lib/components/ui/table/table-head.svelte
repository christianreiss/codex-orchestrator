<script lang="ts">
  import type { HTMLThAttributes } from "svelte/elements";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  type Props = HTMLThAttributes & { class?: string; children?: Snippet };
  let { class: className, children, ...rest }: Props = $props();
</script>

<th
  class={cn(
    "h-9 whitespace-nowrap px-3 shadow-[inset_0_-1px_0_hsl(var(--border))] text-left align-middle text-body-sm font-medium text-muted-foreground [&:has([role=checkbox])]:pr-0", // slop-ok: the inset shadow is the sticky header rule; a border scrolls away
    className,
  )}
  {...rest}
>
  {@render children?.()}
</th>
