<script lang="ts">
  /** One article of the manual, with every other one a click away. */
  import { prefersReducedMotion } from "svelte/motion";
  import { MediaQuery } from "svelte/reactivity";
  import { createQuery } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import BookOpen from "@lucide/svelte/icons/book-open";
  import { manualQueries } from "#lib/api/manual.ts";
  import ArticleView from "#lib/components/manual/ArticleView.svelte";
  import ManualNav from "#lib/components/manual/ManualNav.svelte";
  import OnThisPage from "#lib/components/manual/OnThisPage.svelte";
  import { renderMarkdown } from "#lib/components/manual/markdown.ts";
  import { IconAction, PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";

  const slug = $derived(page.params.slug ?? "");
  const manifest = createQuery(() => manualQueries.manifest());
  const articles = $derived(manifest.data?.articles ?? []);
  const position = $derived(articles.findIndex((entry) => entry.slug === slug));
  const unknown = $derived(articles.length > 0 && position < 0);
  const article = createQuery(() => ({ ...manualQueries.article(slug), enabled: !unknown }));
  const text = $derived(article.data ? renderMarkdown(article.data.body) : null);

  const besideList = new MediaQuery("(min-width: 1024px)");
  const besideContents = new MediaQuery("(min-width: 1400px)");
  let browseOpen = $state(false);
  let active = $state<string | null>(null);
  $effect(() => { void slug; browseOpen = false; });

  function jump(id: string) {
    document.getElementById(id)?.scrollIntoView({ behavior: prefersReducedMotion.current ? "auto" : "smooth" });
    const url = new URL(page.url.href);
    url.hash = id;
    void goto(url, { shallow: true, replace: true, state: page.state });
  }
</script>

<div class="flex min-h-full items-stretch">
  {#if besideList.current}
    <aside aria-label="Manual navigation" class="sticky top-0 h-[var(--panel-height)] w-60 shrink-0 self-start border-r"><ManualNav {articles} activeSlug={slug} class="h-full" /></aside>
  {/if}
  <div class="min-w-0 flex-1">
    <PageShell title={unknown ? "Article not found" : (articles[position]?.title ?? slug)} inlineActions>
      {#snippet actions()}
        {#if text?.toc.length && !besideContents.current}<OnThisPage toc={text.toc} menu onGo={jump} />{/if}
        {#if !besideList.current}<IconAction label="Browse manual" onclick={() => (browseOpen = true)}><BookOpen /></IconAction>{/if}
      {/snippet}
      {#if unknown}
        <StateBlock state="empty" message="Nothing here is called “{slug}”" description="The article may have been renamed.">
          {#snippet action()}<Button variant="outline" href={resolve("manual")}>Open the manual</Button>{/snippet}
        </StateBlock>
      {:else if article.isError}
        <StateBlock state="error" cause={article.error} message="Could not load article: {article.error.message}" onRetry={() => void article.refetch()} />
      {:else if !text}
        <div class="max-w-[65ch]"><StateBlock state="loading" message="Loading the article" rows={8} /></div>
      {:else}
        <div class="flex gap-12">
          <ArticleView html={text.html} bind:active previous={articles[position - 1]} next={articles[position + 1]} />
          {#if text.toc.length && besideContents.current}<aside aria-label="Article contents" class="flex w-52 shrink-0"><OnThisPage toc={text.toc} {active} onGo={jump} /></aside>{/if}
        </div>
      {/if}
    </PageShell>
  </div>
</div>

{#if !besideList.current}
  <Sheet.Root bind:open={browseOpen}>
    <Sheet.Content side="right" focusSelf class="flex w-full flex-col px-0 sm:max-w-md">
      <Sheet.Header class="px-5"><Sheet.Title>Manual</Sheet.Title><Sheet.Description class="sr-only">Search, and every article by topic.</Sheet.Description></Sheet.Header>
      <ManualNav {articles} activeSlug={slug} class="flex-1 px-2" />
    </Sheet.Content>
  </Sheet.Root>
{/if}
