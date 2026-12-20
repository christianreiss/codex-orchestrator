<script lang="ts">
  import { engineLabel as labelForEngine, ENGINE_META } from "#lib/constants/engines.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { tick, untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import Check from "@lucide/svelte/icons/check";
  import { CODEX_MODELS, CLAUDE_MODEL_OPTIONS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS, REASONING_EFFORT_OPTIONS } from "#lib/constants/models.ts";
  import { modelDefaultsMutation, modelDefaultsQuery, modelDefaultsQueryKey } from "#lib/api/settings.ts";
  import GatedFallbackNote from "./GatedFallbackNote.svelte";
  import type { ModelDefaultsEngine, ModelDefaultsUpdate, ModelDefaultsValue } from "#lib/api/types.ts";

  let { engine }: { engine: ModelDefaultsEngine } = $props();
  const stableEngine = untrack(() => engine);
  const label = labelForEngine(stableEngine);
  const labels = { codex: CODEX_MODELS, claude: CLAUDE_MODEL_OPTIONS, grok: GROK_MODEL_OPTIONS, kimi: KIMI_MODEL_OPTIONS }[stableEngine];
  const query = modelDefaultsQuery(stableEngine);
  const mutation = modelDefaultsMutation(stableEngine);
  const client = useQueryClient();
  const queryKey = modelDefaultsQueryKey(stableEngine);

  let confirmed = $state<ModelDefaultsValue | null>(null);
  let model = $state("");
  let effort = $state<string | null>(null);
  let contextWindow = $state<number | null>(null);
  let saving = $state(false);
  let needsRefresh = $state(false);
  let saveError = $state("");
  let saved = $state(false);
  let card: HTMLElement;

  // A gated model is offered only while the server reports its gate open; the stored choice stays listed.
  const catalog = $derived((confirmed?.catalog ?? []).filter((entry) => !entry.entitlement || (confirmed?.entitlements ?? []).includes(entry.entitlement) || entry.model === model));
  const selected = $derived(catalog.find((entry) => entry.model === model));
  const disabled = $derived(saving || needsRefresh || query.isPending || query.isError || !confirmed);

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
        // Query observers batch notifications. Ignore a previous snapshot still
        // in the store after a write has already replaced the cached value.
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

  async function save(update: ModelDefaultsUpdate, focused: HTMLInputElement) {
    if (disabled || !confirmed) return;
    if (stableEngine === "grok" && update.context_window === undefined) {
      const entry = catalog.find((item) => item.model === update.model);
      const nextWindow = contextWindow !== null && entry?.context_windows?.includes(contextWindow)
        ? contextWindow : entry?.default_context_window;
      if (nextWindow !== undefined) update = { ...update, context_window: nextWindow };
    }
    if (update.model === model && update.reasoning_effort === effort && (update.context_window ?? null) === contextWindow) return;
    const previous = confirmed;
    saving = true;
    saved = false;
    saveError = "";
    model = update.model;
    effort = update.reasoning_effort ?? null;
    contextWindow = update.context_window ?? null;
    try {
      // A read begun before this write must never put the old selection back.
      await client.cancelQueries({ queryKey });
      // A stored Mythos default shown as its fallback (gate closed) is sent as
      // stored: an effort change must not replace it with the fallback.
      const fallback = previous.gated_fallback;
      const value = await mutation.mutateAsync(fallback && update.model === fallback.rendered ? { ...update, model: fallback.stored } : update);
      // The shared mutation invalidates on settlement. Replace that overlapping
      // read with the authoritative write response.
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, value);
      apply(value);
      saved = true;
    } catch (error) {
      apply(previous);
      saveError = error instanceof Error ? error.message : "The settings could not be saved.";
      await client.cancelQueries({ queryKey });
      // A lost response may still have committed the write. Reconcile before
      // another selection; failed reads keep the controls locked.
      await refresh();
    } finally {
      saving = false;
      await tick();
      // Disabled native inputs lose focus. Restore only if the operator has
      // not moved on to another control or engine.
      if (document.activeElement === document.body || document.activeElement === focused) {
        card.querySelector<HTMLInputElement>(`input[name="${focused.name}"]:checked:not(:disabled)`)?.focus({ preventScroll: true });
      }
    }
  }

  function chooseModel(value: string, input: HTMLInputElement) {
    const entry = catalog.find((item) => item.model === value);
    if (entry) void save({ model: value, reasoning_effort: entry.default_effort }, input);
  }
</script>

<!-- Named region (the engine's Section heading is the visible title); radios auto-save. -->
<section bind:this={card} aria-label={label} class="min-w-0">
  {#if query.isPending}
    <StateBlock state="loading" rows={2} message={`Loading ${label} defaults`} />
  {:else}
   <div class="flex flex-wrap items-start gap-x-8 gap-y-4">
    <fieldset {disabled} class="min-w-0 flex-1 basis-72">
      <legend class="mb-1.5 text-body-sm font-medium">Default model</legend>
      <div class="grid grid-cols-2 gap-1.5 rounded-md bg-muted p-1">
        {#each catalog as entry (entry.model)}
          <label class="relative min-w-0 cursor-pointer">
            <input type="radio" name={`${stableEngine}-quick-model`} value={entry.model} checked={model === entry.model}
              onchange={(event) => chooseModel(entry.model, event.currentTarget)} class="peer sr-only" />
            <span class="flex min-h-9 items-center justify-between gap-2 rounded-md px-3 py-1.5 text-body-sm font-medium text-muted-foreground transition-colors peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:outline-solid peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-disabled:cursor-wait peer-disabled:opacity-60">
              <span class="min-w-0 break-words">{labels.find((item) => item.value === entry.model)?.label ?? entry.model}</span>
              <Check class={`h-4 w-4 shrink-0 ${model === entry.model ? "opacity-100" : "opacity-0"}`} aria-hidden="true" />
            </span>
          </label>
        {/each}
      </div>
    </fieldset>

    <fieldset {disabled} class="min-w-0 flex-1 basis-72">
      <legend class="mb-1.5 text-body-sm font-medium">{stableEngine === "claude" ? "Effort level" : "Reasoning effort"}</legend>
      {#if selected && selected.persistent_efforts.length > 0}
        <div class="grid grid-cols-3 gap-1 rounded-md bg-muted p-1">
          {#each selected.persistent_efforts as value (value)}
            <label class="relative min-w-0 cursor-pointer">
              <input type="radio" name={`${stableEngine}-quick-effort`} {value} checked={effort === value}
                onchange={(event) => void save({ model, reasoning_effort: value }, event.currentTarget)} class="peer sr-only" />
              <span class="flex min-h-9 flex-col items-center justify-center rounded-md px-1 py-1 text-body-sm font-medium text-muted-foreground transition-colors peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:outline-solid peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-disabled:cursor-wait peer-disabled:opacity-60">
                {REASONING_EFFORT_OPTIONS.find((item) => item.value === value)?.label ?? value}
                {#if value === selected.default_effort}<span class="text-caption font-normal">Default</span>{/if}
              </span>
            </label>
          {/each}
        </div>
      {:else if selected}
        <p class="rounded-md bg-muted px-3 py-2 text-body-sm text-muted-foreground">No effort setting</p>
      {/if}
    </fieldset>

    {#if stableEngine === "grok" && selected?.context_windows?.length}
      <fieldset {disabled} class="min-w-0 flex-1 basis-72">
        <legend class="mb-1.5 text-body-sm font-medium">Context window</legend>
        <div class="grid grid-cols-2 gap-1.5 rounded-md bg-muted p-1">
          {#each selected.context_windows as value (value)}
            <label class="relative min-w-0 cursor-pointer">
              <input type="radio" name={`${stableEngine}-quick-context`} {value} checked={contextWindow === value}
                onchange={(event) => void save({ model, reasoning_effort: effort, context_window: value }, event.currentTarget)} class="peer sr-only" />
              <span class="flex min-h-9 flex-col items-center justify-center rounded-md px-3 py-1 text-body-sm font-medium text-muted-foreground transition-colors peer-checked:bg-background peer-checked:text-foreground peer-checked:shadow-xs peer-focus-visible:outline-solid peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-disabled:cursor-wait peer-disabled:opacity-60">
                {value / 1_000}k tokens
                {#if value === selected.default_context_window}<span class="text-caption font-normal">Default</span>{/if}
              </span>
            </label>
          {/each}
        </div>
        <p class="mt-1 text-caption text-muted-foreground">Default for new Grok sessions.</p>
      </fieldset>
    {/if}
   </div>
  {/if}

  <div class="mt-3 min-h-5 text-caption text-muted-foreground" role="status" aria-live="polite">
    {#if saving}Saving…{:else if needsRefresh && query.isFetching}Refreshing saved settings…{:else if saved}Saved{:else}Selections save automatically.{/if}
  </div>
  <GatedFallbackNote fallback={stableEngine === "claude" ? confirmed?.gated_fallback : null} />
  {#if confirmed?.stored_model}
    <p class="text-caption text-muted-foreground">Saved model {confirmed.stored_model} → {confirmed.model} under the current models policy.</p>
  {/if}
  {#if saveError}
    <p class="mt-2 text-body-sm text-destructive" role="alert">Could not save: {saveError}</p>
  {/if}
  {#if query.isError}
    <div class="mt-2">
      <StateBlock state={query.data ? "stale" : "error"} cause={query.error} message={`Could not load the latest ${label} defaults: ${query.error.message}.`} description={query.data ? "Showing the last loaded defaults." : undefined} onRetry={refresh} busy={query.isFetching || saving} retryLabel={`Retry ${label} defaults`} />
    </div>
  {/if}
</section>
