<script lang="ts">
  /** What to enter in an app: the address of each API, who answers it, and the full request addresses on demand. */
  import CopyValue from "#lib/components/access/CopyValue.svelte";
  import SideSheet from "#lib/components/access/SideSheet.svelte";
  import { MoreOptions, StateBlock } from "#lib/components/page/index.ts";
  import { apiStateQuery, apiSurfacesQuery, engineStateQuery } from "#lib/api/settings.ts";
  import type { ApiBackendEngine } from "#lib/api/types.ts";
  import { cn } from "#lib/utils/cn.ts";
  import { backendSummary, draftRoute, surfaceDraft, surfaceKeys, surfaceLabel, surfaceStatus } from "./gateway-model";
  import { BACKEND_LABEL, connectionUrls, summaryContext } from "./connection";

  let { open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void } = $props();
  const query = apiSurfacesQuery();
  const apiState = apiStateQuery();
  const engines = engineStateQuery();
  const origin = typeof window === "undefined" ? "" : window.location.origin;

  /** One status per API, by its own default route; "unknown" never claims that it is on. */
  const rows = $derived.by(() => {
    const engineRows = engines.isError ? undefined : engines.data?.engines;
    const engineEnabled = (engine: ApiBackendEngine) => engineRows?.find((entry) => entry.engine === engine)?.enabled;
    const ctx = { allTrafficOff: apiState.isError ? undefined : apiState.data?.disabled, engineEnabled, pending: apiState.isPending || engines.isPending, engineLabel: (engine: ApiBackendEngine) => BACKEND_LABEL[engine] };
    return (query.data?.surfaces ?? []).map((row) => {
      const status = surfaceStatus(row, ctx);
      const { title } = backendSummary(draftRoute(surfaceDraft(row), row), row, summaryContext(engineEnabled, undefined));
      return { row, status, words: status.tone === "ok" ? `${title} answers` : status.label, urls: connectionUrls(surfaceKeys(row.surface), `${origin}${row.base_path}`) };
    });
  });
</script>

<SideSheet {open} {onOpenChange} title="Addresses" description="An app needs one of these and an app key.">
  {#if query.isError}
    <StateBlock state="error" message={`Could not load the addresses: ${query.error?.message ?? "unknown error"}`} cause={query.error} onRetry={() => void query.refetch()} />
  {:else if query.isPending}
    <StateBlock state="loading" message="Loading the addresses" rows={4} />
  {:else}
    {#if apiState.isError || engines.isError}<p role="alert" class="text-body-sm text-destructive">Could not check the APIs: {apiState.error?.message ?? engines.error?.message}</p>{/if}
    <ul class="divide-y">
      {#each rows as { row, status, words, urls } (row.surface)}
        <li class="py-3 first:pt-0" data-endpoint={row.surface}>
          <div class="flex flex-wrap items-baseline justify-between gap-x-3">
            <h3 class="text-body font-medium">{surfaceLabel(row.surface)}</h3>
            <p class={cn("text-body-sm", status.needsAction ? "text-warning" : "text-muted-foreground")}>{words}</p>
          </div>
          <CopyValue {...urls[0]!} label={`${row.base_path} URL`} hideLabel class="py-0.5" />
          <MoreOptions label="Full request addresses"><div class="-mt-2 divide-y">{#each urls.slice(1) as url (url.label)}<CopyValue {...url} />{/each}</div></MoreOptions>
        </li>
      {/each}
    </ul>
  {/if}
</SideSheet>
