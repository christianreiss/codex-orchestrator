<script lang="ts">
  /** The gateway APIs as one card each, the two ways an answer is paid for, and the one editor behind "Change". */
  import KeyRound from "@lucide/svelte/icons/key-round";
  import { toast } from "svelte-sonner";
  import { resolve } from "$app/paths";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { apiSurfaceMutation, apiSurfacesQuery } from "#lib/api/settings.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { ApiKeyEngine, ApiSurfaceId, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { missingCapabilityReason } from "#lib/auth/capabilities.ts";
  import ApiCard from "./ApiCard.svelte";
  import BackendSheet from "./BackendSheet.svelte";
  import { summaryContext } from "./connection";
  import { answerSteps, backendSummary, draftRoute, surfaceDraft, surfaceKeys } from "./gateway-model";

  let { onShowKeys }: { onShowKeys?: (tab: ApiKeyEngine) => void } = $props();

  const query = apiSurfacesQuery();
  const mutation = apiSurfaceMutation({ onError: (err) => toast.error(err.message) });
  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();

  const rows = $derived(query.data?.surfaces ?? []);
  const context = $derived(summaryContext($fleet.isEnabled, keysQuery.data?.keys));
  const routeOfRow = (row: ApiSurfaceRow) => draftRoute(surfaceDraft(row), row);
  // Who answers spends provider keys, so the source is `keys.manage`; the engine and the switch are
  // `settings.manage`. Either one opens the editor, which names what the viewer cannot change.
  const canSetBackend = $derived($authStore.can("settings.manage"));
  const changeReason = $derived(canSetBackend || $authStore.can("keys.manage") ? null : missingCapabilityReason("keys.manage"));
  const switchReason = $derived(canSetBackend ? null : missingCapabilityReason("settings.manage"));

  let editSurface = $state<ApiSurfaceId | null>(null);
  let editOpen = $state(false);
  const editRow = $derived(rows.find((row) => row.surface === editSurface));

  function setEnabled(row: ApiSurfaceRow, enabled: boolean) {
    mutation.mutate(
      { surface: row.surface, disabled: !enabled },
      { onSuccess: () => toast.success(`${row.base_path} ${enabled ? "enabled" : "disabled"}`) },
    );
  }
</script>

<dl class="mb-4 mt-4 grid gap-x-8 gap-y-3 text-body-sm md:grid-cols-2">
  <div>
    <dt class="flex items-center gap-2 font-medium"><span class="h-2.5 w-2.5 rounded-full bg-foreground" aria-hidden="true"></span>A subscription answers</dt>
    <dd class="text-muted-foreground">One of the plans you already pay for does the work, such as Claude or Codex. No bill per request, but it uses up the plan's limit.</dd>
  </div>
  <div>
    <dt class="flex items-center gap-2 font-medium"><KeyRound class="h-3.5 w-3.5" aria-hidden="true" />An API key answers</dt>
    <dd class="text-muted-foreground">The request goes straight to the provider, such as OpenAI. The provider charges your account there for every request.</dd>
  </div>
</dl>

{#if query.isError}
  <div class="mb-3"><StateBlock state={rows.length ? "stale" : "error"} message={`Failed to load the APIs: ${query.error?.message ?? "unknown error"}`} cause={query.error} onRetry={() => void query.refetch()} busy={query.isFetching} /></div>
{/if}
{#if query.isPending}
  <StateBlock state="loading" message="Loading the APIs" />
{:else if rows.length}
  <div class="grid gap-4 lg:grid-cols-2">
    {#each rows as row (row.surface)}
      {@const route = routeOfRow(row)}
      <ApiCard
        {row}
        steps={answerSteps(route, row, context)}
        summary={backendSummary(route, row, context)}
        {changeReason}
        {switchReason}
        switching={mutation.isPending}
        onChange={() => { editSurface = row.surface; editOpen = true; }}
        onToggle={(enabled) => setEnabled(row, enabled)}
        onShowKeys={() => onShowKeys?.(surfaceKeys(row.surface))}
      />
    {/each}
  </div>
{/if}

{#snippet qa(question: string, answer: string)}
  <div><dt class="font-medium text-foreground">{question}</dt><dd>{answer}</dd></div>
{/snippet}
<details class="mt-3 text-body-sm text-muted-foreground">
  <summary class="w-fit cursor-pointer py-1 pointer-coarse:py-3">Common questions</summary>
  <dl class="mt-1 max-w-prose space-y-3">
    {@render qa("Does the address decide who answers?", "No. It only decides which format the app speaks. An app made for OpenAI can be answered by Claude.")}
    {@render qa("Can one app be treated differently?", "Yes. Give its key its own choice on the Gateway keys tab. That key then ignores the choice made here.")}
    {@render qa("Which model answers?", "The one the app asks for. If a subscription does not have the API's usual models, such as GPT on the OpenAI API, its standard model answers, set below. The answer names the model that was used.")}
    {@render qa("When does a subscription take over from an API key?", "Only when no key could take the request, or when the monthly credit is used up, depending on your choice. Once the provider has replied, even with an error, or did not reply in time, nobody else is asked.")}
    {@render qa("What can a subscription not do?", "Embeddings, file uploads, batches, file search and code interpreters. Grok and Kimi Code also take no images. Searching the web works with Claude, and with Codex on the OpenAI API.")}
    {@render qa("What does the app see when nobody can answer?", "Error 503. If the monthly credit is used up and a subscription cannot do that kind of request, error 402 with the date the credit renews.")}
  </dl>
  <p class="mt-3"><a class="text-primary underline-offset-2 hover:underline" href={resolve("manual/shortcuts-api")}>All rules in the manual</a></p>
</details>

<BackendSheet bind:open={editOpen} surface={editRow} />
