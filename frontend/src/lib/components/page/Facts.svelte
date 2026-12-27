<script lang="ts">
  /** Facts about one object: the name of the fact in quiet ink, its value beside it. */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  let { label, children, class: className }: { label?: string; children: Snippet; class?: string } = $props();
</script>

<dl class={cn("divide-y text-body", className)} aria-label={label}>{@render children()}</dl>
