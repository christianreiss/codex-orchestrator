<script lang="ts">
  import { renderMarkdown } from "$lib/portal/markdown";
  import { demoteHeadings } from "$lib/demote-headings";
  import DOMPurify from "dompurify";
  let { text }: { text: string } = $props();
  const html = $derived(DOMPurify.sanitize(demoteHeadings(renderMarkdown(text), "h3"), { ALLOWED_URI_REGEXP: /^(?:https?:|\/admin(?:\/|\?|$)|#)/i }));
</script>
<div class="md-prose md-prose-tight min-w-0 max-w-[65ch] break-words [overflow-wrap:anywhere]">{@html html}</div>
