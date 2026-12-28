<script lang="ts">
  /** Text as it is, coloured when its language is known. The highlighter escapes all of it; nothing runs. */
  import { enhancers, loadEnhancers } from "#lib/chat/enhancers.svelte.ts";
  import { escapeHtml } from "#lib/chat/markdown.ts";
  import { cn } from "#lib/utils/cn.ts";

  let { text, language = "", label, class: className }: { text: string; language?: string; label: string; class?: string } = $props();
  /** Beyond this, colouring would hold up the page. */
  const COLOUR_UP_TO = 200_000;
  $effect(() => { if (language) loadEnhancers(true, false); });
  const html = $derived((language && text.length <= COLOUR_UP_TO && enhancers.value.highlight?.(text, language)) || escapeHtml(text));
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -- a box that scrolls must be reachable by keyboard -->
<pre tabindex="0" role="region" aria-label={label} class={cn("chat-code overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-body-sm outline-hidden focus-visible:ring-2 focus-visible:ring-ring", className)}><code>{@html html}</code></pre>
