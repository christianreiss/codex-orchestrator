<script lang="ts">
  /** How far something is, as a small bar with its words: "4 of 8". */
  import { cn } from "#lib/utils/cn.ts";
  let { done, total, label, class: className }: { done: number; total: number; /** Reads the pair: "4 of 8 tasks done". */ label: string; class?: string } = $props();
</script>

<span class={cn("inline-flex items-center gap-2.5 whitespace-nowrap tabular-nums", className)} role="img" aria-label={label}>
  <span class="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-border" aria-hidden="true"><span class="block h-full rounded-full bg-primary transition-[width] duration-500 ease-operator" style:width="{total ? Math.round((done / total) * 100) : 0}%"></span></span>
  <span aria-hidden="true">{done} of {total}</span>
</span>
