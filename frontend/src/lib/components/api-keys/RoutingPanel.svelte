<script lang="ts">
  /**
   * The Who answers tab: one row per API with the address an app uses, who answers there and its switch,
   * then the model a subscription falls back to, and the switch for all traffic. The ids of the retired
   * Configure panel stay, so old links still land on their control.
   */
  import { toast } from "svelte-sonner";
  import { ReadOnly, rowReport, SettingsGroup, StateBlock } from "#lib/components/page/index.ts";
  import ApiStateSection from "#lib/components/settings/ApiStateSection.svelte";
  import { apiStateQuery, apiSurfaceMutation, apiSurfacesQuery } from "#lib/api/settings.ts";
  import { providerKeysQuery } from "#lib/api/provider-keys.ts";
  import type { ApiKeyEngine, ApiSurfaceId, ApiSurfaceRow } from "#lib/api/types.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { plural, type Verdict, type VerdictPart } from "#lib/verdict/verdict.ts";
  import ApiRow from "./ApiRow.svelte";
  import BackendSheet from "./BackendSheet.svelte";
  import StandardModels from "./StandardModels.svelte";
  import { summaryContext } from "./connection";
  import { answerSteps, backendSummary, draftRoute, surfaceDraft, surfaceKeys, surfaceLabel } from "./gateway-model";

  type Props = { onShowKeys: (engine: ApiKeyEngine) => void; /** The page's one line about the APIs; null while they load. */ verdict?: Verdict | null };
  let { onShowKeys, verdict = $bindable(null) }: Props = $props();

  const query = apiSurfacesQuery();
  const apiState = apiStateQuery();
  const mutation = apiSurfaceMutation();
  const fleet = useFleetEngines();
  const keysQuery = providerKeysQuery();

  const context = $derived(summaryContext($fleet.isEnabled, keysQuery.data?.keys));
  const rows = $derived((query.data?.surfaces ?? []).map((row) => {
    const route = draftRoute(surfaceDraft(row), row);
    const summary = backendSummary(route, row, context);
    // An engine that is off on purpose is no alarm while no app key uses its API.
    return { row, steps: answerSteps(route, row, context), summary, urgent: !row.disabled && summary.warning !== null && (summary.needsAction || row.key_count > 0) };
  }));
  // Who answers spends provider keys, so the source is `keys.manage`; the engine and the switch are
  // `settings.manage`. Either one opens the editor, which names what the viewer cannot change.
  const canSwitch = $derived($authStore.can("settings.manage"));
  const canSource = $derived($authStore.can("keys.manage"));

  $effect(() => {
    if (!rows.length) { verdict = null; return; }
    if (apiState.data?.disabled) { verdict = { lead: { text: "All API traffic is off", tone: "warning" }, parts: [] }; return; }
    const waits = rows.filter((entry) => entry.urgent);
    const silent = rows.filter(({ row, summary, urgent }) => !row.disabled && !urgent && summary.unanswered).length;
    const off = rows.filter(({ row }) => row.disabled).length;
    const working = rows.length - waits.length - off - silent;
    const parts: VerdictPart[] = [
      ...(waits.length === 1 ? [{ text: `The ${surfaceLabel(waits[0]!.row.surface)} API needs you`, tone: "warning" as const }] : waits.length ? [{ text: `${waits.length} APIs need you`, tone: "warning" as const }] : []),
      ...(working ? [{ text: plural(working, "API answers", "APIs answer"), tone: "muted" as const }] : []),
      ...(off + silent ? [{ text: `${off + silent} off`, tone: "muted" as const }] : []),
    ];
    verdict = { lead: parts[0]!, parts: parts.slice(1) };
  });

  let editSurface = $state<ApiSurfaceId | null>(null);
  let editOpen = $state(false);
  const editRow = $derived(query.data?.surfaces.find((row) => row.surface === editSurface));
  const setEnabled = (row: ApiSurfaceRow, enabled: boolean) => mutation.mutate({ surface: row.surface, disabled: !enabled }, { onSuccess: () => toast.success(`${row.base_path} ${enabled ? "enabled" : "disabled"}`) });
</script>

<div id="configuration" class="scroll-mt-20 space-y-8">
  <div class="space-y-3">
    {#if !canSwitch}<ReadOnly needs={canSource ? "settings.manage" : "keys.manage"} />{/if}
    {#if query.isError && rows.length}<StateBlock state="stale" message="Could not refresh the APIs" cause={query.error} onRetry={() => void query.refetch()} busy={query.isFetching} />{/if}
    <SettingsGroup id="exposed-apis" title="Who answers your apps" hideTitle loading={query.isPending && "Loading the APIs"} rows={4} failed={query.isError && !rows.length && { message: `Could not load the APIs: ${query.error?.message ?? "unknown error"}`, cause: query.error, onRetry: () => void query.refetch() }}>
      {#each rows as { row, steps, summary, urgent } (row.surface)}
        <ApiRow {row} {steps} {summary} {urgent} canChange={canSwitch || canSource} {canSwitch} switching={mutation.isPending} report={mutation.variables?.surface === row.surface ? rowReport(mutation) : undefined} onChange={() => { editSurface = row.surface; editOpen = true; }} onToggle={(enabled) => setEnabled(row, enabled)} onShowKeys={() => onShowKeys(surfaceKeys(row.surface))} />
      {/each}
    </SettingsGroup>
  </div>

  <StandardModels />

  <SettingsGroup id="service-availability" title="All API traffic" hideTitle><ApiStateSection /></SettingsGroup>
</div>

<BackendSheet bind:open={editOpen} surface={editRow} />
