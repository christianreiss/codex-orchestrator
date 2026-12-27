<script lang="ts">
  /** An address without a page, or a page that did not load. */
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { base } from "#lib/utils/base-path.ts";
  // Not from the page barrel: the error page loads with the sign-in screens.
  import PageShell from "#lib/components/page/PageShell.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  const missing = $derived(page.status === 404);
  /** SvelteKit's own words for an unexpected error say nothing. */
  const cause = $derived(page.error?.message && page.error.message !== "Internal Error" ? page.error.message : null);
  let retrying = false;

  async function retryPage() {
    if (retrying) return;
    retrying = true;
    // WebKit can retain a failed module import across a document reload.
    // A regular fetch makes restored assets available to the module loader again.
    const prefix = new URL(`${base}/_app/immutable/`, location.origin).href;
    const assets = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    const failed = assets.filter((entry) => entry.name.startsWith(prefix) && entry.name.endsWith(".js")
      && (entry.responseStatus >= 400 || entry.decodedBodySize === 0));
    const urls = new Set(failed.map((entry) => entry.name));
    const signal = AbortSignal.timeout(3000);
    await Promise.allSettled([...urls].map((url) => fetch(url, { signal })));
    window.location.reload();
  }
</script>

{#snippet overview()}<Button href={resolve("dashboard")}>Return to Overview</Button>{/snippet}
{#snippet retry()}
  <div class="flex flex-col items-center gap-2">
    <Button onclick={retryPage}>Retry</Button>
    <Button variant="link" size="sm" href={resolve("dashboard")}>Return to Overview</Button>
  </div>
{/snippet}

<PageShell title={missing ? "Page not found" : "Page unavailable"}>
  {#if missing}
    <StateBlock state="empty" message="Nothing at {page.url.pathname}" description="The address is old or mistyped." action={overview} />
  {:else}
    <StateBlock state="empty" message={cause ?? "This page did not load"} description="Retry fetches it again, in the newest version of the console." action={retry} />
  {/if}
</PageShell>
