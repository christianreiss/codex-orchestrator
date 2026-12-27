<script lang="ts">
  /** One article to read, in a column of 65 characters, with its neighbours at the end. Reports which heading is being read. */
  import { resolve } from "$app/paths";
  import type { ManualArticleSummary } from "#lib/api/types.ts";
  import { focusWhatScrolls } from "#lib/components/authoring/focusWhatScrolls.ts";
  import { attachCopyButtons } from "#lib/portal/browser.ts";

  type Props = { html: string; active?: string | null; previous?: ManualArticleSummary; next?: ManualArticleSummary };
  let { html, active = $bindable(null), previous, next }: Props = $props();
  let content = $state<HTMLElement>();

  $effect(() => {
    if (!html || !content) return;
    attachCopyButtons(content);
    const forget = focusWhatScrolls(content);
    const start = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
    start?.scrollIntoView();

    const headings = [...content.querySelectorAll<HTMLElement>("h2[id], h3[id]")];
    const panel = content.closest("main");
    const read = () => { active = (headings.findLast((heading) => heading.getBoundingClientRect().top < 160) ?? headings[0])?.id ?? null; };
    read();
    panel?.addEventListener("scroll", read, { passive: true });
    return () => {
      forget();
      panel?.removeEventListener("scroll", read);
    };
  });
</script>

{#snippet neighbour(word: string, article: ManualArticleSummary, side: string)}
  <a href={resolve(`manual/${article.slug}`)} class="-mx-3 block rounded-lg px-3 py-2.5 outline-hidden transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring {side}"><span class="block text-caption text-muted-foreground">{word}</span><span class="text-body font-medium">{article.title}</span></a>
{/snippet}

<article class="min-w-0 max-w-[65ch] flex-1 text-body-lg">
  <div bind:this={content} class="md-prose">{@html html}</div>
  {#if previous || next}
    <nav aria-label="Previous and next article" class="mt-14 grid grid-cols-2 gap-8 border-t pt-3">
      <div>{#if previous}{@render neighbour("Previous", previous, "")}{/if}</div>
      <div>{#if next}{@render neighbour("Next", next, "text-right")}{/if}</div>
    </nav>
  {/if}
</article>
