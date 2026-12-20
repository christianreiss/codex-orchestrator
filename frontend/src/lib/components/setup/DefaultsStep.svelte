<script lang="ts">
  import type { Engine } from "../../constants/engines";
  import { engineLabel } from "#lib/constants/engines.ts";
  /**
   * Fleet model defaults — and, more importantly, the step that turns MCP on.
   *
   * A fresh install has no row in `client_config_documents`. Without one,
   * `resolveManagedFeatureContext` sets `mcp = { enabled: false, reason:
   * 'config_missing' }` and skills, memory, projects and secrets all
   * short-circuit on that *before their own switches are read*. Turning
   * Projects on in the next step provably does nothing until this row exists.
   *
   * `POST /admin/model-defaults/codex` is the only thing that creates it. The
   * GET returns a plausible default that was never persisted, which is why the
   * console can look configured while every managed feature is dark.
   *
   * So codex is POSTed unconditionally — including when the operator answered
   * "none yet" on the engines step, because this is about MCP activation and not
   * about credentials. The Codex pickers are only shown when Codex is a chosen
   * engine; otherwise the catalog default is saved without asking. Claude, Grok
   * and Kimi persist defaults when selected.
   *
   * The wizard's Skip calls `persist()` too, with whatever is selected — the
   * catalog defaults when nothing was touched — so skipping never leaves the
   * row missing.
   */
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Label } from "#lib/components/ui/label/index.ts";
  import * as Select from "#lib/components/ui/select/index.ts";
  import { ModelSelect } from "#lib/components/ui/model-select/index.ts";
  import { Alert, AlertDescription, AlertTitle } from "#lib/components/ui/alert/index.ts";
  import { modelDefaultsQuery, modelDefaultsMutation } from "#lib/api/settings.ts";
  import { invalidateSetup } from "#lib/api/setup.ts";
  import type {
    ModelDefaultsCatalogEntry,
    ModelDefaultsEngine,
    ModelDefaultsValue,
  } from "#lib/api/types.ts";
  import StepQueryState from "./StepQueryState.svelte";
  import GatedFallbackNote from "#lib/components/settings/GatedFallbackNote.svelte";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  type Props = { engines: (Engine)[] };
  let { engines }: Props = $props();

  const qc = useQueryClient();
  // Configuration stays editable while an engine is off fleet-wide; the note
  // only says the values wait for it to come back.
  const fleet = useFleetEngines();

  // Codex is always saved here; see the header comment.
  const targets = untrack((): ModelDefaultsEngine[] =>
    ["codex", ...engines.filter((engine) => engine !== "codex")],
  );

  const showCodex = untrack(() => engines.includes("codex"));

  const codexQuery = modelDefaultsQuery("codex");
  const claudeQuery = modelDefaultsQuery("claude");
  const grokQuery = modelDefaultsQuery("grok");
  const kimiQuery = modelDefaultsQuery("kimi");
  const codexMutation = modelDefaultsMutation("codex", {});
  const claudeMutation = modelDefaultsMutation("claude", {});
  const grokMutation = modelDefaultsMutation("grok", {});
  const kimiMutation = modelDefaultsMutation("kimi", {});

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

  $effect(() => seed("codex", codexQuery.data));
  $effect(() => seed("claude", claudeQuery.data));
  $effect(() => seed("grok", grokQuery.data));
  $effect(() => seed("kimi", kimiQuery.data));

  // ModelSelect only binds the model; keep the effort valid for whichever
  // model is now selected.
  $effect(() => {
    for (const engine of targets) {
      const data = { codex: codexQuery.data, claude: claudeQuery.data, grok: grokQuery.data, kimi: kimiQuery.data }[engine];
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

  const loading = $derived(
    codexQuery.isLoading || (targets.includes("claude") && claudeQuery.isLoading) || (targets.includes("grok") && grokQuery.isLoading) || (targets.includes("kimi") && kimiQuery.isLoading),
  );
  const loadError = $derived(
    codexQuery.error?.message ??
      (targets.includes("claude") ? claudeQuery.error?.message : undefined) ??
      (targets.includes("grok") ? grokQuery.error?.message : undefined) ??
      (targets.includes("kimi") ? kimiQuery.error?.message : undefined) ??
      null,
  );

  /** Function, not `$derived`: derived state cannot be exported from a
  * component. The caller's own `$derived` still tracks what this reads. */
  export function isBusy(): boolean {
    return codexMutation.isPending || claudeMutation.isPending || grokMutation.isPending || kimiMutation.isPending;
  }

  async function save(engine: ModelDefaultsEngine): Promise<void> {
    const query = { codex: codexQuery, claude: claudeQuery, grok: grokQuery, kimi: kimiQuery }[engine];
    // Skip can land here before the catalog arrived; fetch it rather than
    // POSTing an empty model.
    const data = query.data ?? (await query.refetch()).data;
    if (!data) throw new Error(`Could not load ${engineLabel(engine)} models`);
    const draft = drafts[engine];
    const model = draft.init && draft.model ? draft.model : data.model;
    const entry = data.catalog.find((item) => item.model === model) ?? null;
    const effort = draft.init && draft.model === model ? draft.effort : effortFor(data, model, data.reasoning_effort);
    const mutation = { codex: codexMutation, claude: claudeMutation, grok: grokMutation, kimi: kimiMutation }[engine];
    // A stored Mythos default shown as its fallback (gate closed) is saved as
    // stored, so Continue or Skip never replaces it with the fallback.
    const fallback = data.gated_fallback;
    await mutation.mutateAsync({
      model: fallback && model === fallback.rendered ? fallback.stored : model,
      reasoning_effort: (entry?.persistent_efforts.length ?? 0) > 0 ? effort || null : null,
    });
  }

  /** Returns false when a write failed, so the wizard can hold position. */
  export async function persist(): Promise<boolean> {
    try {
      for (const engine of targets) await save(engine);
      invalidateSetup(qc);
      toast.success("Fleet defaults saved");
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save fleet defaults");
      return false;
    }
  }
</script>

{#snippet engineBlock(engine: ModelDefaultsEngine, data: ModelDefaultsValue | undefined)}
  {@const label = engineLabel(engine)}
  {@const catalog = data?.catalog ?? []}
  {@const entry = catalog.find((item) => item.model === drafts[engine].model) ?? null}
  {@const efforts = entry?.persistent_efforts ?? []}
  <div class="grid gap-3 sm:grid-cols-2">
    <div class="grid min-w-0 gap-1.5">
      <Label for="setup-{engine}-model">{label} model</Label>
      <ModelSelect
        id="setup-{engine}-model"
        label="{label} model"
        bind:value={drafts[engine].model}
        options={catalog.map((item) => ({ label: item.model, value: item.model, ...(item.entitlement ? { gate: item.entitlement } : {}) }))}
        placeholder="Select model"
        class="w-full"
      />
    </div>
    <div class="grid min-w-0 gap-1.5">
      <Label for="setup-{engine}-effort">
        {engine === "claude" ? "Effort level" : "Reasoning effort"}
      </Label>
      {#if efforts.length > 0}
        <Select.Root
          type="single"
          value={drafts[engine].effort}
          onValueChange={(v) => {
            if (typeof v === "string") drafts[engine].effort = v;
          }}
        >
          <Select.Trigger id="setup-{engine}-effort" class="w-full">
            <Select.Value placeholder="Select effort">{drafts[engine].effort}</Select.Value>
          </Select.Trigger>
          <Select.Content>
            {#each efforts as effort (effort)}
              <Select.Item value={effort} label={effort}>{effort}</Select.Item>
            {/each}
          </Select.Content>
        </Select.Root>
      {:else}
        <p id="setup-{engine}-effort" class="flex h-9 items-center text-body text-muted-foreground">
          Not supported by this model
        </p>
      {/if}
    </div>
  </div>
  {#if engine === "claude"}<div class="mt-2"><GatedFallbackNote fallback={data?.gated_fallback} /></div>{/if}
  {#if !$fleet.isEnabled(engine)}
    <p class="mt-1.5 text-body-sm text-muted-foreground">
      {label} is disabled fleet-wide. These defaults are saved now and apply when it is turned back on.
    </p>
  {/if}
{/snippet}

<div class="space-y-5">
  <Alert variant="info">
    <AlertTitle>This step activates MCP for the fleet</AlertTitle>
    <AlertDescription>
      These values are baked into every managed host's config. Saving them also writes the
      fleet client config — which is what skills, memory, projects and secrets check before
      anything else. Until it exists, those features stay dark no matter how their own
      switches are set. Skipping saves the defaults shown here.
    </AlertDescription>
  </Alert>

  {#if loading || loadError}
    <StepQueryState
      {loading}
      error={loadError}
      subject="the model catalog"
      onRetry={() => {
        void codexQuery.refetch();
        if (targets.includes("claude")) void claudeQuery.refetch();
        if (targets.includes("grok")) void grokQuery.refetch();
        if (targets.includes("kimi")) void kimiQuery.refetch();
      }}
    />
  {:else}
    {#if showCodex}
      {@render engineBlock("codex", codexQuery.data)}
    {:else}
      <p class="text-body-sm text-muted-foreground">
        Codex is not one of your engines, so there is nothing to choose for it. The catalog default is saved and
        writes the fleet client config that turns on skills, memory, projects and secrets.
      </p>
    {/if}
    {#if targets.includes("claude")}
      <div class={showCodex ? "border-t pt-4" : ""}>
        {@render engineBlock("claude", claudeQuery.data)}
      </div>
    {/if}
    {#if targets.includes("grok")}
      <div class="border-t pt-4">{@render engineBlock("grok", grokQuery.data)}</div>
    {/if}
    {#if targets.includes("kimi")}
      <div class="border-t pt-4">{@render engineBlock("kimi", kimiQuery.data)}</div>
    {/if}
  {/if}

  <p class="text-body-sm text-muted-foreground">
    New installations follow each engine’s release channel. Choose a fixed native CLI version on the Engines page.
  </p>
</div>
