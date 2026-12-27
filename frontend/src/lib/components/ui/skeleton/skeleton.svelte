<script lang="ts">
  import type { HTMLAttributes } from "svelte/elements";
  import { cn } from "#lib/utils/cn.ts";
  type Props = HTMLAttributes<HTMLDivElement> & { class?: string };
  let { class: className, ...rest }: Props = $props();
</script>

<div class={cn("max-w-full animate-pulse rounded-md bg-secondary", className)} {...rest}></div>
