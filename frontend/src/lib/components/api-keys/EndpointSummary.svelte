<script lang="ts">
  /**
   * The three public API base URLs and whether each one is serving, as a popover
   * off the key list's toolbar. Reference information, not the page's data.
   */
  import Globe from "@lucide/svelte/icons/globe";
  import * as Popover from "#lib/components/ui/popover/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { CopyButton } from "#lib/components/ui/copy-button/index.ts";
  import { Skeleton } from "#lib/components/ui/skeleton/index.ts";
  import { apiStateQuery, apiSurfacesQuery, engineStateQuery } from "#lib/api/settings.ts";
  import type { ApiBackendEngine, ApiKeyEngine } from "#lib/api/types.ts";
  import { answeredByLabel, surfaceKeys, surfaceLabel, surfaceStatus } from "./gateway-model";
  import { BACKEND_LABEL } from "./connection";

  let { onSelect }: { onSelect: (vendor: ApiKeyEngine) => void } = $props();
  const query = apiSurfacesQuery();
  const apiState = apiStateQuery();
  const engines = engineStateQuery();
  const origin = $derived(typeof window === "undefined" ? "" : window.location.origin);
  let open = $state(false);

  /** One status per endpoint, by the API's own default route; "unknown" never claims the endpoint is enabled. */
  const rows = $derived.by(() => {
    const engineRows = engines.isError ? undefined : engines.data?.engines;
    const ctx = {
      allTrafficOff: apiState.isError ? undefined : apiState.data?.disabled,
      engineEnabled: (engine: ApiBackendEngine) => engineRows?.find((entry) => entry.engine === engine)?.enabled,
      pending: apiState.isPending || engines.isPending,
      engineLabel: (engine: ApiBackendEngine) => BACKEND_LABEL[engine],
    };
    return (query.data?.surfaces ?? []).map((row) => {
      const status = surfaceStatus(row, ctx);
      const title = `Answered by: ${answeredByLabel(row.source, row.fallback)}. ${status.detail}`;
      return { row, url: `${origin}${row.base_path}`, status, title };
    });
  });
  // The dot marks only what the operator has to fix; a switched-off API or engine is their own choice.
  const anyOff = $derived(rows.some((entry) => entry.status.needsAction));
</script>

<Popover.Root bind:open>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="outline" aria-label="API endpoints">
        <Globe class="h-4 w-4" />Endpoints
        {#if anyOff}<span class="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true"></span>{/if}
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content align="end" class="w-[28rem] max-w-[calc(100vw-2rem)] space-y-2" aria-label="API endpoints">
    {#if apiState.data?.disabled}
      <p role="status" class="text-body-sm text-warning">All API traffic is disabled. Turn it back on in the Routing tab.</p>
    {/if}
    {#if query.isError}
      <p role="alert" class="text-body-sm text-destructive">Failed to load endpoints: {query.error?.message}</p>
    {:else if query.isPending}
      <div aria-label="Loading endpoints" class="space-y-2">{#each Array(3) as _, i (i)}<Skeleton class="h-6 w-full" />{/each}</div>
    {:else}
      {#if apiState.isError || engines.isError}
        <p role="alert" class="text-body-sm text-destructive">Failed to load API status: {apiState.error?.message ?? engines.error?.message}</p>
      {/if}
      <ul class="divide-y">
        {#each rows as { row, url, status, title } (row.surface)}
          <li class="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-0.5 py-2" data-endpoint={row.surface}>
            <button
              type="button"
              class="w-fit rounded-md text-left text-body font-medium underline-offset-4 hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={`Show ${surfaceLabel(row.surface)} keys`}
              onclick={() => { onSelect(surfaceKeys(row.surface)); open = false; }}
            >{surfaceLabel(row.surface)}</button>
            <span class="flex items-center gap-1.5 text-caption text-muted-foreground" {title}>
              <span aria-hidden="true" class="h-1.5 w-1.5 rounded-full {status.tone === 'ok' ? 'bg-success' : status.needsAction ? 'bg-warning' : 'bg-muted-foreground'}"></span>
              {status.label}
            </span>
            <code class="min-w-0 break-all font-mono text-caption text-muted-foreground">{url}</code>
            <CopyButton value={url} variant="ghost" size="icon" aria-label={`Copy ${row.base_path} URL`} toastMessage={`${row.base_path} URL copied`} />
          </li>
        {/each}
      </ul>
    {/if}
  </Popover.Content>
</Popover.Root>
