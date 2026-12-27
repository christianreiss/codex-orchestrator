<script lang="ts">
  /** Text an author or an agent wrote, as safe Markdown under the page's own headings. */
  import DOMPurify from "dompurify";
  import { focusWhatScrolls } from "#lib/components/authoring/focusWhatScrolls.ts";
  import { demoteHeadings } from "#lib/demote-headings.ts";
  import { renderMarkdown } from "#lib/portal/markdown.ts";
  /** `reading`: the text is what the page is about, in the reading size. */
  let { text, reading = false }: { text: string; reading?: boolean } = $props();
  let node = $state<HTMLElement>();
  const html = $derived(DOMPurify.sanitize(demoteHeadings(renderMarkdown(text), "h3"), { ALLOWED_URI_REGEXP: /^(?:https?:|\/admin(?:\/|\?|$)|#)/i }));
  // A wide table or code block scrolls in its own box, so it has to be reachable with the keyboard.
  $effect(() => { if (html && node) return focusWhatScrolls(node); });
</script>

<div bind:this={node} class={["md-prose md-prose-tight min-w-0 max-w-[65ch] [overflow-wrap:anywhere]", !reading && "md-prose-document"]}>{@html html}</div>
