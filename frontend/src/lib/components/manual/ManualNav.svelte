<script lang="ts">
  /** Beside an article: the search, and every other article by topic. The one being read stays in view. */
  import { resolve } from "$app/paths";
  import type { ManualArticleSummary } from "#lib/api/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { slideIndicator } from "#lib/utils/slide-indicator.ts";
  import SearchBox from "./SearchBox.svelte";
  import SearchResults from "./SearchResults.svelte";
  import { groupArticles } from "./filter";
  import { createManualSearch } from "./manual-search.svelte";

  let { articles, activeSlug, class: className }: { articles: ManualArticleSummary[]; activeSlug?: string; class?: string } = $props();
  const uid = $props.id();

  let words = $state("");
  const found = createManualSearch(() => words, () => articles);

  let list = $state<HTMLElement>();
  let mark = $state<HTMLElement>();
  $effect(() => {
    void activeSlug;
    const active = list?.querySelector<HTMLElement>("[aria-current]");
    if (!list || !active) return;
    const box = list.getBoundingClientRect(), item = active.getBoundingClientRect();
    if (item.top < box.top || item.bottom > box.bottom - 48) list.scrollTop += item.top - box.top - box.height / 3;
  });
</script>

<div class={cn("flex min-h-0 flex-col", className)}>
  <SearchBox bind:value={words} first={found.first?.slug} class="mx-3 mb-2 mt-3.5 shrink-0" />
  <nav bind:this={list} use:slideIndicator={{ active: "[aria-current]", mark }} class="relative isolate min-h-0 flex-1 overflow-y-auto px-3 pb-6" aria-label="Manual articles">
    <span bind:this={mark} class="pointer-events-none absolute left-0 top-0 -z-10 rounded-md bg-accent opacity-0 transition-[transform,width,height,opacity] duration-200 ease-operator" aria-hidden="true"></span>
    {#if found.active}
      <SearchResults {found} query={words} names {activeSlug} onClear={() => (words = "")} />
    {:else}
      {#each groupArticles(articles) as group, index (group.label)}
        <h2 id="{uid}-{index}" class={cn("px-2.5 pb-1 text-caption text-muted-foreground", index ? "pt-4" : "pt-2")}>{group.label}</h2>
        <ul class="space-y-px" aria-labelledby="{uid}-{index}">
          {#each group.articles as article (article.slug)}
            {@const active = article.slug === activeSlug}
            <li><a href={resolve(`manual/${article.slug}`)} class={cn("flex min-h-8 items-center rounded-md px-2.5 py-1 text-body outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11", active ? "font-semibold text-accent-foreground" : "text-foreground/80 hover:bg-muted hover:text-foreground")} aria-current={active ? "page" : undefined}>{article.title}</a></li>
          {/each}
        </ul>
      {/each}
    {/if}
  </nav>
</div>
