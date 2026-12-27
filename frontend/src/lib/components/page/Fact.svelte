<script lang="ts">
  import type { Snippet } from "svelte";
  import { cn } from "#lib/utils/cn.ts";
  type Props = { label: string; value?: string | number | null; mono?: boolean; children?: Snippet; class?: string; testId?: string };
  let { label, value, mono = false, children, class: className, testId }: Props = $props();
</script>

<!-- Name and value share a line; where that leaves the value too little room, it goes under its name. -->
<div class={cn("flex flex-wrap items-baseline gap-x-4 py-2", className)} data-testid={testId}>
  <dt class="w-[var(--fact-label,9rem)] max-w-full shrink-0 text-body-sm text-muted-foreground">{label}</dt>
  <dd class={cn("min-w-0 flex-1 basis-32 break-words", mono && "font-mono text-body-sm")}>{#if children}{@render children()}{:else}{value ?? "—"}{/if}</dd>
</div>
