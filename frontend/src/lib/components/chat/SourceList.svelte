<script lang="ts">
  import type { SearchResult } from "#lib/api/chat.ts";
  let { results }: { results: SearchResult[] } = $props();
  function host(url: string): string { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } }
  const web = (url: string) => /^https?:\/\//i.test(url);
</script>

<ul class="space-y-0.5 text-body-sm">
  {#each results as result (result.url)}
    <li class="flex min-w-0 items-baseline gap-2">
      {#if web(result.url)}<a href={result.url} target="_blank" rel="noopener noreferrer" class="link min-h-6 min-w-0 truncate pointer-coarse:min-h-11 pointer-coarse:content-center">{result.title || result.url}</a>{:else}<span class="min-w-0 truncate">{result.title}</span>{/if}
      <span class="shrink-0 text-muted-foreground">{host(result.url)}</span>
    </li>
  {/each}
</ul>
