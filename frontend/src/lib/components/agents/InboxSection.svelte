<script lang="ts">
  /**
   * A titled group of Agents list rows with its count. A list, not a landmark:
   * the conversation pane owns the "Needs you" region name.
   */
  import type { Snippet } from "svelte";

  let { id, title, count, tone = "muted", children }: {
    id: string;
    title: string;
    count: number;
    /** Needs you uses the attention (warning) tone, never destructive. */
    tone?: "muted" | "attention";
    children: Snippet;
  } = $props();
</script>

<div class="pt-3 first:pt-1 max-sm:first:pt-0">
  <h3 id={id} class="flex items-baseline gap-2 px-3 pb-1 text-caption font-semibold {tone === 'attention' ? 'text-warning-muted-foreground' : 'text-muted-foreground'}">
    {title}<span class="tabular-nums font-medium">{count}</span>
  </h3>
  <ul aria-labelledby={id} class="space-y-0.5">
    {@render children()}
  </ul>
</div>
