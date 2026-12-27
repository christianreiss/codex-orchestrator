<script lang="ts">
  /** One rounded sheet of rows with hairlines between them: a short list or a set of facts that belongs together. */
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";

  type Props = { as?: "div" | "ul" | "dl"; label?: string; testId?: string; class?: string; children: Snippet };
  let { as = "div", label, testId, class: className, children }: Props = $props();
</script>

<svelte:element this={as} class={cn("@container divide-y overflow-clip rounded-xl border bg-card", className)} aria-label={label} data-testid={testId}>{@render children()}</svelte:element>
