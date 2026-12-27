<script lang="ts">
  /** What somebody wrote on a card or in a question: Markdown at the page's text size, in lines that read well. */
  import MarkdownBody from "#lib/components/portal/MarkdownBody.svelte";
  import { cn } from "#lib/utils/cn.ts";
  let { text, quiet = false, class: className }: { text: string; quiet?: boolean; class?: string } = $props();
</script>

<div class={cn("board-text min-w-0 max-w-[44rem] text-body", quiet && "quiet", className)}><MarkdownBody {text} /></div>

<style>
  .board-text :global(.md-prose) { font-size: inherit; }
  .quiet :global(.md-prose) { color: hsl(var(--muted-foreground)); }
</style>
