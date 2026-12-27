<script lang="ts">
  /** One subscription that can answer apps: its standard model, and for Grok and Kimi which models apps may use at all. */
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import { notSaved, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { DEFAULT_MODELS } from "#lib/constants/models.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { BACKEND_LABEL } from "./connection";
  import { ANSWERING, type AnsweringEngine } from "./StandardModels.svelte";

  type Props = { engine: AnsweringEngine; open: boolean; /** Which APIs it answers now, in words. */ usedBy?: string };
  let { engine, open = $bindable(false), usedBy }: Props = $props();

  // A row is keyed by its engine, so the engine never changes under it.
  const api = untrack(() => ANSWERING[engine]);
  const label = $derived(BACKEND_LABEL[engine]);
  const canManage = $derived($authStore.can("settings.manage"));
  const settings = api.settings();
  const save = api.save();
  const models = api.models?.();
  const toggle = api.toggle?.({ onSuccess: (result) => toast.success(`${modelLabel(result.model)} ${result.enabled ? "enabled" : "disabled"}`) });

  const modelLabel = (id: string) => api.options.find((option) => option.value === id)?.label ?? id;
  const stored = $derived(settings.data?.default_model ?? "");
  /** The choice on its way to the server; the stored one shows again when that fails. */
  const model = $derived((save.isPending && save.variables?.default_model) || stored);
  const catalog = $derived(models?.data?.models ?? []);
  // Until the catalog loads, offer every known model rather than an empty picker.
  const options = $derived(catalog.length ? catalog.filter((entry) => entry.enabled).map((entry) => ({ label: modelLabel(entry.id), value: entry.id })) : [...api.options]);
  const modelOff = $derived(catalog.some((entry) => entry.id === stored && !entry.enabled));
  const failure = $derived(settings.error ?? models?.error ?? null);
</script>

<div id={`${engine}-engine`} class="scroll-mt-20">
  <SettingsRow
    id={`${engine}-proxy`} {engine} {label} description={usedBy} value={models && settings.isSuccess ? modelLabel(model) || modelLabel(DEFAULT_MODELS[engine]) : undefined} bind:open
    pending={save.isPending} saved={save.isSuccess}
    error={failure ? `Could not load the ${label} settings: ${failure.message}` : save.error ? notSaved(save.error) : null}
    onRetry={failure ? () => { void settings.refetch(); void models?.refetch(); } : () => { if (save.variables?.default_model) save.mutate({ default_model: save.variables.default_model }); }}
    retryLabel={failure ? `Retry ${label} settings` : undefined}
    note={modelOff ? off : undefined}
    info={models ? limits : undefined}
    children={models ? catalogue : undefined}
    control={models ? undefined : choice}
  />
</div>

{#snippet choice()}
  <ModelSelect id={api.field} bind:value={() => model, (next) => { if (next && next !== stored) save.mutate({ default_model: next }); }} {options} label={`Standard model of ${label}`} placeholder={DEFAULT_MODELS[engine]} class="max-w-full gap-2" disabled={!canManage || !settings.isSuccess || save.isPending} />
{/snippet}

{#snippet limits()}<p>{label} cannot read images sent by an app.</p>{/snippet}
{#snippet off()}<p class="text-body-sm text-warning">{modelLabel(stored)} is off below. Requests that name no model fail until you choose another.</p>{/snippet}
{#snippet catalogue()}
  <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
    <span class="text-body font-medium" aria-hidden="true">Standard model</span>
    {@render choice()}
  </div>
  <div class="space-y-1 border-t pt-4">
    <h4 class="text-body font-medium">Models apps may use</h4>
    <p class="text-body-sm text-muted-foreground">Requests for a model that is off are refused. Your hosts are not affected.</p>
    {#if models?.isPending}<StateBlock state="loading" message={`Loading ${label} models`} rows={3} />
    {:else}
      <ul class="divide-y">
        {#each catalog as entry (entry.id)}
          <li class="flex min-h-11 items-center justify-between gap-4 py-1.5">
            <Label for={`${engine}-model-${entry.id}`} class="min-w-0">{modelLabel(entry.id)}{#if modelLabel(entry.id) !== entry.id}{" "}<span class="font-mono text-caption font-normal text-muted-foreground">{entry.id}</span>{/if}</Label>
            <Switch id={`${engine}-model-${entry.id}`} bind:checked={() => entry.enabled, () => {}} onCheckedChange={(enabled) => toggle?.mutate({ model: entry.id, enabled })} disabled={!canManage || toggle?.isPending} />
          </li>
        {/each}
      </ul>
    {/if}
    {#if toggle?.error}
      <div role="alert" class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p class="min-w-0 text-body-sm text-destructive">{notSaved(toggle.error)}</p>
        <Button variant="outline" size="sm" onclick={() => toggle.mutate(toggle.variables!)}>Try again</Button>
      </div>
    {/if}
  </div>
{/snippet}
