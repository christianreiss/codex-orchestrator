<script lang="ts">
  /**
   * What new sessions of an engine start with: model, effort and, for Grok, the context window. A choice
   * saves at once and its row says how that went; the other engines stay usable meanwhile.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { modelDefaultsMutation, modelDefaultsQuery, modelDefaultsQueryKey } from "#lib/api/settings.ts";
  import type { ModelDefaultsEngine, ModelDefaultsUpdate, ModelDefaultsValue } from "#lib/api/types.ts";
  import { notSaved, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { CLAUDE_MODEL_OPTIONS, CODEX_MODELS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS, REASONING_EFFORT_OPTIONS } from "#lib/constants/models.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import GatedFallbackNote from "./GatedFallbackNote.svelte";

  let { engine }: { engine: ModelDefaultsEngine } = $props();
  const stableEngine = untrack(() => engine);
  const label = engineLabel(stableEngine);
  const models = { codex: CODEX_MODELS, claude: CLAUDE_MODEL_OPTIONS, grok: GROK_MODEL_OPTIONS, kimi: KIMI_MODEL_OPTIONS }[stableEngine];
  const query = modelDefaultsQuery(stableEngine);
  const mutation = modelDefaultsMutation(stableEngine);
  const client = useQueryClient();
  const queryKey = modelDefaultsQueryKey(stableEngine);

  type Field = "model" | "effort" | "context";
  let confirmed = $state<ModelDefaultsValue | null>(null);
  let model = $state("");
  let effort = $state<string | null>(null);
  let contextWindow = $state<number | null>(null);
  /** The row whose choice is being saved, or was saved last. */
  let field = $state<Field>("model");
  let saving = $state(false);
  let needsRefresh = $state(false);
  let saveError = $state<unknown>(null);
  /** The choice sent last, for "Try again". */
  let asked: ModelDefaultsUpdate | null = null;
  let saved = $state(false);

  // A gated model is offered only while the server reports its gate open; the stored choice stays listed.
  const catalog = $derived((confirmed?.catalog ?? []).filter((entry) => !entry.entitlement || (confirmed?.entitlements ?? []).includes(entry.entitlement) || entry.model === model));
  const selected = $derived(catalog.find((entry) => entry.model === model));
  const disabled = $derived(!$authStore.can("settings.manage") || saving || needsRefresh || query.isPending || query.isError || !confirmed);
  const modelName = (id: string) => models.find((item) => item.value === id)?.label ?? id;
  const effortName = (id: string) => REASONING_EFFORT_OPTIONS.find((item) => item.value === id)?.label ?? id;
  const marked = (name: string, isDefault: boolean) => (isDefault ? `${name} (default)` : name);

  function apply(value: ModelDefaultsValue) {
    confirmed = value;
    model = value.model;
    effort = value.reasoning_effort;
    contextWindow = value.context_window ?? null;
  }

  $effect(() => {
    const data = query.data;
    if (!saving && !needsRefresh && !query.isError && data) {
      untrack(() => {
        // Query observers batch notifications. Ignore a previous snapshot still in the store after a
        // write has already replaced the cached value.
        if (data !== client.getQueryData(queryKey)) return;
        if (confirmed && (confirmed.model !== data.model || confirmed.reasoning_effort !== data.reasoning_effort || confirmed.context_window !== data.context_window)) saved = false;
        apply(data);
      });
    }
  });

  async function refresh() {
    needsRefresh = true;
    const result = await query.refetch();
    if (result.isSuccess) {
      apply(result.data);
      needsRefresh = false;
    }
  }

  async function save(update: ModelDefaultsUpdate, changed: Field) {
    if (disabled || !confirmed) return;
    if (stableEngine === "grok" && update.context_window === undefined) {
      const entry = catalog.find((item) => item.model === update.model);
      const nextWindow = contextWindow !== null && entry?.context_windows?.includes(contextWindow) ? contextWindow : entry?.default_context_window;
      if (nextWindow !== undefined) update = { ...update, context_window: nextWindow };
    }
    if (update.model === model && update.reasoning_effort === effort && (update.context_window ?? null) === contextWindow) return;
    const previous = confirmed;
    field = changed;
    saving = true;
    saved = false;
    saveError = null;
    asked = update;
    model = update.model;
    effort = update.reasoning_effort ?? null;
    contextWindow = update.context_window ?? null;
    try {
      // A read begun before this write must never put the old selection back.
      await client.cancelQueries({ queryKey });
      // A stored Mythos default shown as its fallback (gate closed) is sent as stored: an effort change
      // must not replace it with the fallback.
      const fallback = previous.gated_fallback;
      const value = await mutation.mutateAsync(fallback && update.model === fallback.rendered ? { ...update, model: fallback.stored } : update);
      // The shared mutation invalidates on settlement. Replace that overlapping read with the
      // authoritative write response.
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, value);
      apply(value);
      saved = true;
    } catch (error) {
      apply(previous);
      saveError = error;
      await client.cancelQueries({ queryKey });
      // A lost response may still have committed the write. Reconcile before another choice; a failed
      // read keeps the controls locked.
      await refresh();
      const lost = confirmed?.model === update.model && confirmed.reasoning_effort === (update.reasoning_effort ?? null) && (confirmed.context_window ?? null) === (update.context_window ?? null);
      if (lost) { saveError = null; saved = true; }
    } finally {
      saving = false;
    }
  }

  function chooseModel(value: string) {
    const entry = catalog.find((item) => item.model === value);
    if (entry) void save({ model: value, reasoning_effort: entry.default_effort }, "model");
  }
  const report = (row: Field) => ({ pending: saving && field === row, saved: saved && field === row, error: saveError && field === row ? notSaved(saveError) : null, onRetry: () => { if (asked) void save(asked, row); } });
</script>

{#if query.isPending}
  <div class="px-4 py-1"><StateBlock state="loading" rows={2} message={`Loading ${label} defaults`} /></div>
{:else}
  {#if query.isError}
    <div class="px-4 py-3">
      <StateBlock state={query.data ? "stale" : "error"} cause={query.error} message={`Could not load the latest ${label} defaults: ${query.error.message}`} description={query.data ? "Showing the last loaded defaults." : undefined} onRetry={refresh} busy={query.isFetching || saving} retryLabel={`Retry ${label} defaults`} />
    </div>
  {/if}
  {#if confirmed}
    <SettingsRow label="Default model" labelFor="{stableEngine}-default-model" {...report("model")}>
      {#snippet info()}<p>Each model brings its own default effort; choosing one sets both.</p><p>Sessions that are running keep theirs.</p>{/snippet}
      {#snippet note()}
        {#if stableEngine === "claude"}<GatedFallbackNote fallback={confirmed?.gated_fallback} />{/if}
        {#if confirmed?.stored_model}<p class="text-body-sm text-muted-foreground">{modelName(confirmed.stored_model)} is stored, but only current models may start.</p>{/if}
      {/snippet}
      {#snippet control()}
        <SimpleSelect id="{stableEngine}-default-model" value={model} options={catalog.map((entry) => ({ value: entry.model, label: modelName(entry.model) }))} {disabled} onValueChange={chooseModel} />
      {/snippet}
    </SettingsRow>
    {#if selected?.persistent_efforts.length}
      <SettingsRow label="Effort" labelFor="{stableEngine}-default-effort" {...report("effort")}>
        {#snippet control()}
          <SimpleSelect id="{stableEngine}-default-effort" value={effort ?? ""} options={selected.persistent_efforts.map((value) => ({ value, label: marked(effortName(value), value === selected.default_effort) }))} {disabled}
            onValueChange={(value) => void save({ model, reasoning_effort: value }, "effort")} />
        {/snippet}
      </SettingsRow>
    {:else if selected}
      <SettingsRow label="Effort" value="No effort setting" />
    {/if}
    {#if stableEngine === "grok" && selected?.context_windows?.length}
      <SettingsRow label="Context window" labelFor="grok-default-context" {...report("context")}>
        {#snippet control()}
          <SimpleSelect id="grok-default-context" value={contextWindow === null ? "" : String(contextWindow)} options={(selected.context_windows ?? []).map((value) => ({ value: String(value), label: marked(`${value / 1_000}k tokens`, value === selected.default_context_window) }))} {disabled}
            onValueChange={(value) => void save({ model, reasoning_effort: effort, context_window: Number(value) }, "context")} />
        {/snippet}
      </SettingsRow>
    {/if}
  {/if}
{/if}
