<script lang="ts">
  /** What the search found: articles by name first, then those that only mention the words. `names` lists the titles alone, for the narrow column beside an article. */
  import { resolve } from "$app/paths";
  import { ListRow, RowList, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { markWords } from "./filter";
  import type { ManualHit, ManualSearch } from "./manual-search.svelte";

  let { found, query, names = false, activeSlug, onClear }: { found: ManualSearch; query: string; names?: boolean; activeSlug?: string; onClear: () => void } = $props();
  const total = $derived(found.named.length + found.mentioned.length);
</script>

{#snippet hits(label: string, list: ManualHit[])}
  {#if names}
    <ul class="space-y-px" aria-label={label}>
      {#each list as hit (hit.slug)}
        <li><a href={resolve(`manual/${hit.slug}`)} class={cn("flex min-h-8 items-center rounded-md px-2.5 py-1 text-body outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11", hit.slug === activeSlug ? "bg-accent font-semibold text-accent-foreground" : "text-foreground/80 hover:bg-muted hover:text-foreground")} aria-current={hit.slug === activeSlug ? "page" : undefined}>{hit.title}</a></li>
      {/each}
    </ul>
  {:else}
    <RowList {label}>
      {#each list as hit (hit.slug)}
        <ListRow title={hit.title} href={resolve(`manual/${hit.slug}`)}>
          {#snippet metaContent()}<p class="line-clamp-2">{#each markWords(hit.line, query) as part, index (index)}{#if part.hit}<mark class="rounded-sm bg-accent text-accent-foreground">{part.text}</mark>{:else}{part.text}{/if}{/each}</p>{/snippet}
        </ListRow>
      {/each}
    </RowList>
  {/if}
{/snippet}

<p class="sr-only" role="status">{found.pending ? "Searching" : total === 1 ? "1 article found" : `${total} articles found`}</p>
{#if found.named.length}{@render hits("Articles found", found.named)}{/if}
{#if found.mentioned.length}
  <section class={cn(found.named.length > 0 && (names ? "mt-4" : "mt-8"))} aria-label="Also mentioned in">
    <h2 class={names ? "px-2.5 pb-1 text-caption text-muted-foreground" : "mb-1 text-h3"}>{found.named.length ? "Also mentioned in" : "Mentioned in"}</h2>
    {@render hits("Articles that mention it", found.mentioned)}
  </section>
{/if}
{#if found.failed}
  <p class={cn("mt-4 flex flex-wrap items-center gap-x-2 text-body-sm text-muted-foreground", names && "px-2.5")}>Only names were searched; the texts could not be. <Button variant="ghost" size="sm" onclick={found.retry}>Retry</Button></p>
{:else if !total && found.pending}
  <div class={names ? "px-2.5" : undefined}><StateBlock state="loading" message="Searching" rows={3} /></div>
{:else if !total}
  {#if names}<p class="px-2.5 py-2 text-body-sm text-muted-foreground">Nothing found</p>{:else}<StateBlock state="no-match" message="Nothing matches “{query.trim()}”" description="Try another word, or fewer of them.">{#snippet action()}<Button variant="outline" onclick={onClear}>Show all articles</Button>{/snippet}</StateBlock>{/if}
{/if}
