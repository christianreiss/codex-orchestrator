<script lang="ts">
  /**
   * The model and effort new sessions start with, and the write that turns the shared features on: a fresh
   * server has no client config document, and without one skills, memory, projects and secrets stay off
   * whatever their switches say. Saving the Codex default is the only thing that creates it, so Codex is
   * saved whatever way the step is left (the page calls `persist()` for Back too), also when it is not one
   * of the engines.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { modelDefaultsQuery, modelDefaultsMutation } from "#lib/api/settings.ts";
  import { invalidateSetup } from "#lib/api/setup.ts";
  import type { ModelDefaultsCatalogEntry, ModelDefaultsEngine, ModelDefaultsValue } from "#lib/api/types.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { Panel, StateBlock } from "#lib/components/page/index.ts";
  import GatedFallbackNote from "#lib/components/settings/GatedFallbackNote.svelte";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { engineLabel, type Engine } from "#lib/constants/engines.ts";
  import { CLAUDE_MODEL_OPTIONS, CODEX_MODELS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS, REASONING_EFFORT_OPTIONS } from "#lib/constants/models.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  type Props = { engines: Engine[] };
  let { engines }: Props = $props();

  const qc = useQueryClient();
  const fleet = useFleetEngines();
  const targets = untrack((): ModelDefaultsEngine[] => ["codex", ...engines.filter((engine) => engine !== "codex")]);
  /** The engines the operator chooses for; the Codex default is saved without asking when it is none of them. */
  const shown = untrack(() => targets.filter((engine) => engines.includes(engine)));

  const codexQuery = modelDefaultsQuery("codex");
  const claudeQuery = modelDefaultsQuery("claude");
  const grokQuery = modelDefaultsQuery("grok");
  const kimiQuery = modelDefaultsQuery("kimi");
  const codexMutation = modelDefaultsMutation("codex", {});
  const claudeMutation = modelDefaultsMutation("claude", {});
  const grokMutation = modelDefaultsMutation("grok", {});
  const kimiMutation = modelDefaultsMutation("kimi", {});

  const queries = { codex: codexQuery, claude: claudeQuery, grok: grokQuery, kimi: kimiQuery };
  const NAMES = { codex: CODEX_MODELS, claude: CLAUDE_MODEL_OPTIONS, grok: GROK_MODEL_OPTIONS, kimi: KIMI_MODEL_OPTIONS };
  const modelName = (engine: ModelDefaultsEngine, id: string) => NAMES[engine].find((item) => item.value === id)?.label ?? id;
  const effortName = (id: string) => `${REASONING_EFFORT_OPTIONS.find((item) => item.value === id)?.label ?? id} effort`;

  type Draft = { model: string; effort: string; init: boolean };
  let drafts = $state<Record<ModelDefaultsEngine, Draft>>({
    codex: { model: "", effort: "", init: false },
    claude: { model: "", effort: "", init: false },
    grok: { model: "", effort: "", init: false },
    kimi: { model: "", effort: "", init: false },
  });

  function defaultEffort(entry: ModelDefaultsCatalogEntry | null): string {
    if (!entry) return "";
    if (entry.default_effort && entry.persistent_efforts.includes(entry.default_effort)) {
      return entry.default_effort;
    }
    return entry.persistent_efforts[0] ?? "";
  }

  function effortFor(data: ModelDefaultsValue, model: string, current: string | null): string {
    const entry = data.catalog.find((item) => item.model === model) ?? null;
    return current && entry?.persistent_efforts.includes(current) ? current : defaultEffort(entry);
  }

  function seed(engine: ModelDefaultsEngine, data: ModelDefaultsValue | undefined): void {
    if (!data || drafts[engine].init) return;
    drafts[engine] = {
      model: data.model,
      effort: effortFor(data, data.model, data.reasoning_effort),
      init: true,
    };
  }

  for (const engine of targets) $effect(() => seed(engine, queries[engine].data));

  // ModelSelect only binds the model; keep the effort valid for whichever
  // model is now selected.
  $effect(() => {
    for (const engine of targets) {
      const data = queries[engine].data;
      const draft = drafts[engine];
      if (!data || !draft.init) continue;
      const entry = data.catalog.find((item) => item.model === draft.model) ?? null;
      if (entry && draft.effort && !entry.persistent_efforts.includes(draft.effort)) {
        draft.effort = defaultEffort(entry);
      } else if (entry && !draft.effort && entry.persistent_efforts.length > 0) {
        draft.effort = defaultEffort(entry);
      }
    }
  });

  const loading = $derived(targets.some((engine) => queries[engine].isLoading));
  const loadError = $derived(targets.map((engine) => queries[engine].error).find(Boolean) ?? null);
  let failure = $state<string | null>(null);
  let saving = $state(false);
  let refusedOnce = $state(false);

  export function problem(): string | null {
    return failure;
  }
  export function isBusy(): boolean {
    return saving;
  }
  /** A save failed here, so the step may be left without one. */
  export function refused(): boolean {
    return refusedOnce;
  }

  async function save(engine: ModelDefaultsEngine): Promise<void> {
    const query = queries[engine];
    // Back can land here before the catalog arrived; fetch it rather than
    // POSTing an empty model.
    const data = query.data ?? (await query.refetch()).data;
    if (!data) throw new Error(`Could not load ${engineLabel(engine)} models`);
    const draft = drafts[engine];
    const model = draft.init && draft.model ? draft.model : data.model;
    const entry = data.catalog.find((item) => item.model === model) ?? null;
    const effort = draft.init && draft.model === model ? draft.effort : effortFor(data, model, data.reasoning_effort);
    const mutation = { codex: codexMutation, claude: claudeMutation, grok: grokMutation, kimi: kimiMutation }[engine];
    // A stored Mythos default shown as its fallback (gate closed) is saved as
    // stored, so leaving the step never replaces it with the fallback.
    const fallback = data.gated_fallback;
    await mutation.mutateAsync({
      model: fallback && model === fallback.rendered ? fallback.stored : model,
      reasoning_effort: (entry?.persistent_efforts.length ?? 0) > 0 ? effort || null : null,
    });
  }

  /** Returns false when a write failed, so the wizard can hold position. */
  export async function persist(): Promise<boolean> {
    failure = null;
    saving = true;
    try {
      for (const engine of targets) await save(engine);
      invalidateSetup(qc);
      return true;
    } catch (err) {
      failure = err instanceof Error ? err.message : "The fleet defaults could not be saved.";
      refusedOnce = true;
      return false;
    } finally {
      saving = false;
    }
  }
</script>

{#if loadError}
  <StateBlock state="error" cause={loadError} message="Could not load the model catalog: {loadError.message}" onRetry={() => targets.forEach((engine) => void queries[engine].refetch())} />
{:else if loading}
  <StateBlock state="loading" rows={Math.max(1, shown.length)} message="Loading the model catalog" />
{:else}
  <div class="space-y-3">
    {#if shown.length > 0}
      <Panel>
        {#each shown as engine (engine)}
          {@const label = engineLabel(engine)}
          {@const catalog = queries[engine].data?.catalog ?? []}
          {@const efforts = catalog.find((item) => item.model === drafts[engine].model)?.persistent_efforts ?? []}
          <!-- Model and effort stand below each other where both no longer fit side by side (a narrow phone, large text). -->
          <div class="@container flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3.5">
            <EngineMark {engine} class="h-5 w-5" />
            <Label for="setup-{engine}-model" class="min-w-0 flex-1">{label} model</Label>
            <div class="flex min-w-0 gap-2 max-sm:basis-full @max-[18rem]:flex-col">
              <ModelSelect id="setup-{engine}-model" label="{label} model" bind:value={drafts[engine].model} placeholder="Choose a model" class="min-w-0 flex-1 @max-[18rem]:flex-none sm:w-52 sm:flex-none"
                options={catalog.map((item) => ({ label: modelName(engine, item.model), value: item.model, ...(item.entitlement ? { gate: item.entitlement } : {}) }))} />
              {#if efforts.length > 0}
                <SimpleSelect id="setup-{engine}-effort" aria-label="{label} effort" value={drafts[engine].effort} class="w-[9.5rem] shrink-0 @max-[18rem]:w-full" onValueChange={(value) => (drafts[engine].effort = value)}
                  options={efforts.map((value) => ({ value, label: effortName(value) }))} />
              {:else}
                <span class="flex w-[9.5rem] shrink-0 items-center px-3 text-body-sm text-muted-foreground">No effort setting</span>
              {/if}
            </div>
            {#if engine === "claude"}<div class="basis-full empty:hidden"><GatedFallbackNote fallback={queries.claude.data?.gated_fallback} /></div>{/if}
            {#if !$fleet.isEnabled(engine)}<p class="basis-full text-body-sm text-muted-foreground">{label} is off; this waits until it is back.</p>{/if}
          </div>
        {/each}
      </Panel>
    {/if}
    {#if !shown.includes("codex")}<p class="text-body-sm text-muted-foreground">Codex is not one of your engines; its default is saved so the shared features work.</p>{/if}
  </div>
{/if}
