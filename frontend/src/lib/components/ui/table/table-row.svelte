<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  type Props = HTMLAttributes<HTMLTableRowElement> & { class?: string; children?: Snippet };
  let { class: className, children, ...rest }: Props = $props();
</script>

<tr
  class={cn(
    "border-b border-border transition-colors duration-100 hover:bg-muted data-[state=selected]:bg-accent",
    className,
  )}
  {...rest}
>
  {@render children?.()}
</tr>
