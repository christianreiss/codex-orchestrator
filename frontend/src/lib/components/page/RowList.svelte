<script lang="ts">
  /** A list of `ListRow`s: hairlines between rows as in `DataTable`, text aligned with the page's edge, hairlines and hover area a little wider. */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  let { label, children, class: className }: { label?: string; children: Snippet; class?: string } = $props();
</script>

<ul class={cn("-mx-3 [&>li+li]:before:absolute [&>li+li]:before:inset-x-0 [&>li+li]:before:top-0 [&>li+li]:before:h-px [&>li+li]:before:bg-border", className)} aria-label={label}>{@render children()}</ul>
