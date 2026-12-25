<script lang="ts" module>
  import {
    claudeSettingsMutation, claudeSettingsQuery, grokModelToggleMutation, grokModelsQuery, grokSettingsMutation, grokSettingsQuery,
    kimiModelToggleMutation, kimiModelsQuery, kimiSettingsMutation, kimiSettingsQuery,
  } from "#lib/api/settings.ts";
  import { CLAUDE_MODEL_OPTIONS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS } from "#lib/constants/models.ts";

  /** The engines with settings for answering apps; Codex has none. */
  const API = {
    claude: { settings: claudeSettingsQuery, save: claudeSettingsMutation, options: CLAUDE_MODEL_OPTIONS, field: "claude-model", models: null, toggle: null },
    grok: { settings: grokSettingsQuery, save: grokSettingsMutation, options: GROK_MODEL_OPTIONS, field: "grok-proxy-model", models: grokModelsQuery, toggle: grokModelToggleMutation },
    kimi: { settings: kimiSettingsQuery, save: kimiSettingsMutation, options: KIMI_MODEL_OPTIONS, field: "kimi-proxy-model", models: kimiModelsQuery, toggle: kimiModelToggleMutation },
  } as const;
  export type SubscriptionEngine = keyof typeof API;
</script>

<script lang="ts">
  /**
   * One subscription's settings for answering apps, folded to a line that says
   * its standard model and which APIs it answers. The rows share a `name`, so
   * the browser keeps one open at a time; a folded row keeps its draft.
   */
  import { untrack } from "svelte";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import { toast } from "svelte-sonner";
  import { StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import SwitchRow from "#lib/components/settings/SwitchRow.svelte";
  import { DEFAULT_MODELS } from "#lib/constants/models.ts";
  import { BACKEND_LABEL } from "./connection";

  type Props = {
    engine: SubscriptionEngine;
    open: boolean;
    /** Which APIs it answers now, in words; null while unknown. */
    usedBy: string | null;
  };
  let { engine, open = $bindable(false), usedBy }: Props = $props();

  // A row is keyed by its engine, so the engine never changes under it.
  const api = untrack(() => API[engine]);
  const label = $derived(BACKEND_LABEL[engine]);
  const settings = api.settings();
  const save = api.save({ onSuccess: () => toast.success(`${label} standard model saved`) });
  const models = api.models?.();
  const toggle = api.toggle?.({ onSuccess: (result) => toast.success(`${modelLabel(result.model)} ${result.enabled ? "enabled" : "disabled"}`) });

  const modelLabel = (id: string) => api.options.find((option) => option.value === id)?.label ?? id;
  let model = $state("");
  let initialized = false;
  $effect(() => {
    if (!initialized && settings.data) {
      model = settings.data.default_model;
      initialized = true;
    }
  });

  const stored = $derived(settings.data?.default_model);
  const catalog = $derived(models?.data?.models ?? []);
  // Until the catalog loads, offer every known model rather than an empty picker.
  const options = $derived(catalog.length ? catalog.filter((entry) => entry.enabled).map((entry) => ({ label: modelLabel(entry.id), value: entry.id })) : api.options);
  const modelDisabled = $derived(catalog.some((entry) => entry.id === model && !entry.enabled));
  const loadError = $derived(settings.error ?? models?.error ?? null);
  const saveError = $derived(save.error ?? toggle?.error ?? null);
  const ready = $derived(settings.isSuccess && (!models || models.isSuccess));
</script>

<details id={`${engine}-proxy`} name="subscription-settings" class="group scroll-mt-20" bind:open>
  <summary class="flex cursor-pointer list-none items-start gap-2 py-3 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
    <ChevronRight class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
    <span class="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style:background-color={`hsl(var(--persona-${engine}))`} aria-hidden="true"></span>
    <span class="min-w-0">
      <span class="block text-body font-medium">{label}</span>
      <span class="block text-body-sm text-muted-foreground">{[stored ? `Standard model: ${modelLabel(stored)}` : null, usedBy].filter(Boolean).join(" · ")}</span>
    </span>
  </summary>
  <div id={`${engine}-engine`} class="grid max-w-2xl scroll-mt-20 gap-4 pb-5 pl-6">
    {#if loadError}<StateBlock state="error" message={`Could not load the ${label} settings: ${loadError.message}`} cause={loadError} retryLabel={`Retry ${label} settings`} onRetry={() => { void settings.refetch(); void models?.refetch(); }} />{/if}
    <div class="grid gap-2">
      <Label for={api.field}>Standard model</Label>
      <ModelSelect id={api.field} bind:value={model} {options} label="Standard model" placeholder={DEFAULT_MODELS[engine]} class="w-full" />
      {#if modelDisabled}<p class="text-body-sm text-destructive">{modelLabel(model)} is switched off below. Requests that name no model fail until you choose another one.</p>{/if}
      <p class="text-body-sm text-muted-foreground">Answers when the app names no model, or one of the API's usual models that {label} does not have.{api.models ? ` ${label} cannot read images sent by an app.` : ""}</p>
      <div class="flex flex-wrap items-center gap-3">
        <Button size="sm" aria-label={`Save standard model of ${label}`} disabled={save.isPending || !ready || !model || modelDisabled || model === stored} onclick={() => save.mutate({ default_model: model })}>{save.isPending ? "Saving…" : "Save standard model"}</Button>
        {#if save.isSuccess && model === stored}<span role="status" class="text-body-sm text-muted-foreground">Saved</span>{/if}
      </div>
    </div>
    {#if toggle && models}
      <div class="grid gap-2">
        <h3 class="text-body font-medium">Models apps may use</h3>
        <p class="text-body-sm text-muted-foreground">A model that is off is not offered to apps, and requests for it are refused. {label} on your hosts is not affected. Changes save immediately.</p>
        {#if models.isPending}
          <StateBlock state="loading" message={`Loading ${label} models`} rows={3} />
        {:else}
          {#each catalog as entry (entry.id)}
            <SwitchRow id={`${engine}-model-${entry.id}`} label={modelLabel(entry.id)} description={entry.id} checked={entry.enabled} disabled={toggle.isPending} onCheckedChange={(enabled) => toggle.mutate({ model: entry.id, enabled })} />
          {/each}
        {/if}
      </div>
    {/if}
    {#if saveError}<p role="alert" class="text-body-sm text-destructive">Not saved: {saveError.message}</p>{/if}
  </div>
</details>
