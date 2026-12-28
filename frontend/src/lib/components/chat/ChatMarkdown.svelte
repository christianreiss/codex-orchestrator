<script lang="ts">
  /** An answer as Markdown. Finished blocks are drawn once; while it streams only the last one changes. */
  import DOMPurify from "dompurify";
  import { toast } from "svelte-sonner";
  import { blockSplitter, renderBlock, type Block, type Enhancers, type Rendered } from "#lib/chat/markdown.ts";
  import { enhancers, loadEnhancers } from "#lib/chat/enhancers.svelte.ts";
  import { copyTextToClipboard } from "#lib/utils/copy-text.ts";

  let { text, streaming = false }: { text: string; streaming?: boolean } = $props();

  const split = blockSplitter();
  const blocks = $derived(split(text, streaming));
  let cache = new WeakMap<Block, Rendered>();
  let cachedWith: Enhancers | null = null;

  function sanitize(html: string): string {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true, mathMl: true },
      FORBID_TAGS: ["style", "img", "form", "input", "iframe", "object", "embed", "video", "audio", "source", "svg"],
      FORBID_ATTR: ["style", "srcset", "src"],
      ADD_ATTR: ["target"],
    });
  }
  const drawn = $derived.by(() => {
    const using = enhancers.value;
    if (using !== cachedWith) { cache = new WeakMap(); cachedWith = using; }
    return blocks.map((block) => {
      let rendered = cache.get(block);
      if (!rendered) {
        const result = renderBlock(block.raw, using);
        rendered = { ...result, html: sanitize(result.html) };
        cache.set(block, rendered);
      }
      return { key: block.start, ...rendered };
    });
  });
  $effect(() => loadEnhancers(drawn.some((b) => b.needsHighlight), drawn.some((b) => b.needsMath)));

  /** Runs again when its block's HTML changes: sets the math renderer's styles through the DOM. */
  const styled = (html: string) => (node: HTMLElement) => {
    if (html.includes("data-css")) for (const element of node.querySelectorAll<HTMLElement>("[data-css]")) element.style.cssText = element.dataset.css!;
  };

  async function copy(event: MouseEvent) {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-copy-code]");
    if (!button) return;
    const code = button.closest("figure")?.querySelector("code")?.textContent ?? "";
    if (!(await copyTextToClipboard(code))) { toast.error("Copy failed"); return; }
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -- it only delegates the clicks of the copy buttons inside -->
<div class="md-prose chat-md" onclick={copy}>
  {#each drawn as block (block.key)}<div class="chat-block" {@attach styled(block.html)}>{@html block.html}</div>{/each}
</div>
