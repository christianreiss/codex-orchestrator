<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  type Props = HTMLAttributes<HTMLDivElement> & { class?: string; children?: Snippet };
  let { class: className, children, ...rest }: Props = $props();
</script>

<div class={cn("flex items-center p-5 pt-0 sm:p-6 sm:pt-0", className)} {...rest}>
  {@render children?.()}
</div>
