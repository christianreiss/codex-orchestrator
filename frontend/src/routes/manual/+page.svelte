<script lang="ts">
  /** The manual's front page: a search that answers while you type, and under it every article by topic. */
  import { createQuery } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { manualQueries } from "#lib/api/manual.ts";
  import SearchBox from "#lib/components/manual/SearchBox.svelte";
  import SearchResults from "#lib/components/manual/SearchResults.svelte";
  import { groupArticles } from "#lib/components/manual/filter.ts";
  import { createManualSearch } from "#lib/components/manual/manual-search.svelte.ts";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { UrlFilters } from "#lib/utils/url-filters.svelte.ts";

  const manifest = createQuery(() => manualQueries.manifest());
  const articles = $derived(manifest.data?.articles ?? []);
  const groups = $derived(groupArticles(articles));
  const starters = $derived(groups[0]?.label === "Start here" ? groups[0] : null);

  const filters = new UrlFilters({ q: "" });
  const found = createManualSearch(() => filters.values.q, () => articles);
</script>

<PageShell title="Manual">
  <SearchBox bind:value={filters.values.q} first={found.first?.slug} class="max-w-xl" />
  {#if manifest.isLoading}
    <StateBlock state="loading" message="Loading the manual" rows={10} />
  {:else if manifest.isError}
    <StateBlock state="error" cause={manifest.error} message="Could not load the manual: {manifest.error.message}" onRetry={() => void manifest.refetch()} />
  {:else if found.active}
    <div class="max-w-3xl"><SearchResults {found} query={filters.values.q} onClear={() => filters.clear()} /></div>
  {:else if !articles.length}
    <StateBlock state="empty" message="No articles here" description="This installation came without its manual." />
  {:else}
    {#if starters}
      <section aria-labelledby="manual-start" class="mt-2">
        <h2 id="manual-start" class="text-h3">Start here</h2>
        <ul class="mt-1 grid gap-x-8 sm:grid-cols-3">
          {#each starters.articles as article (article.slug)}
            <li class="relative -mx-3 rounded-lg px-3 py-2.5 transition-colors hover:bg-muted">
              <a href={resolve(`manual/${article.slug}`)} class="text-body font-medium text-primary outline-hidden after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring">{article.title}</a>
              <p class="mt-0.5 text-body-sm text-muted-foreground">{article.summary}</p>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    <div class="mt-2 gap-x-8 sm:columns-2 xl:columns-3">
      {#each starters ? groups.slice(1) : groups as group, index (group.label)}
        <section aria-labelledby="manual-group-{index}" class="mb-7 break-inside-avoid">
          <h2 id="manual-group-{index}" class="text-h3">{group.label}</h2>
          <ul class="-mx-3 mt-1">
            {#each group.articles as article (article.slug)}
              <li><a href={resolve(`manual/${article.slug}`)} class="flex min-h-9 items-center rounded-md px-3 py-1.5 text-body text-foreground/85 outline-hidden transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">{article.title}</a></li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
  {/if}
</PageShell>
