<script lang="ts">
  /**
   * When Claude Code shortens a long conversation. clx puts the choice into its --settings overlay,
   * which outranks user and project settings (docs/interface-clx.md, "Auto-compact").
   */
  import { untrack } from "svelte";
  import { modelPolicyQuery } from "#lib/api/model-policy.ts";
  import { claudeAutoCompactQuery, claudeAutoCompactMutation, type ClaudeAutoCompactValue } from "#lib/api/settings.ts";
  import { DraftGuard, EditorForm, MoreOptions, SegmentedControl, SettingsRow } from "#lib/components/page/index.ts";
  import { filterModelOptions } from "#lib/components/ui/model-select/policy.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { CLAUDE_MODEL_OPTIONS, type ModelOption } from "#lib/constants/models.ts";
  import { authStore } from "#lib/stores/auth.ts";

  type Mode = ClaudeAutoCompactValue["mode"];
  type Models = ClaudeAutoCompactValue["models"];
  const MODES: { value: Mode; label: string; meaning: string }[] = [
    { value: "auto", label: "Auto", meaning: "Each model uses the window Claude Code sets for it." },
    { value: "per_model", label: "Per model", meaning: "Auto, except for the models set below." },
    { value: "unmanaged", label: "Up to the user", meaning: "The fleet sets nothing; /autocompact and settings.json on the host decide." },
  ];
  const WINDOWS = [
    { value: "auto", label: "Auto" },
    ...[200, 300, 400, 500, 600, 700, 800, 900].map((k) => ({ value: String(k * 1000), label: `${k}k tokens` })),
    { value: "1000000", label: "1M tokens" },
  ];

  const query = claudeAutoCompactQuery();
  const mutation = claudeAutoCompactMutation();
  const policy = modelPolicyQuery("claude");
  const canManage = $derived($authStore.can("settings.manage"));

  let mode = $state<Mode>("auto");
  let models = $state<Models>({});
  let baseline = $state("");
  // Windows count only per model; the other modes store none.
  const draft = $derived<ClaudeAutoCompactValue>({ mode, models: mode === "per_model" ? { ...models } : {} });
  /** The models with a window of their own; "auto" is the same as no entry. */
  const own = (value: Models) => Object.entries(value ?? {}).filter(([, window]) => window !== "auto").sort(([a], [b]) => a.localeCompare(b));
  const signature = (value: ClaudeAutoCompactValue) => JSON.stringify([value.mode, own(value.models)]);
  const dirty = $derived(baseline !== "" && signature(draft) !== baseline);
  const conflict = $derived(dirty && query.data !== undefined && signature(query.data) !== baseline);
  function adopt(value: ClaudeAutoCompactValue) { mode = value.mode; models = { ...value.models }; baseline = signature(value); }
  $effect(() => { const data = query.data; if (data?.mode) untrack(() => { if (!dirty) adopt(data); }); });

  // A Mythos model is listed while its gate is open or the setting already names it. Only the gate
  // filters here: every other model stays editable, current or not.
  const rows = $derived(filterModelOptions(CLAUDE_MODEL_OPTIONS, policy.data ? { ...policy.data, latest_only: false } : undefined, Object.keys(models)));
  /** Replaced models without a saved window of their own. A draft does not move a model, so nothing jumps while someone chooses. */
  const older = $derived.by(() => {
    const open = new Set([...(policy.data?.latest_models ?? rows.map((model) => model.value)), ...own(query.data?.models ?? {}).map(([id]) => id)]);
    return rows.filter((model) => !open.has(model.value));
  });
  const olderSet = $derived(older.filter((model) => model.value in models).length);
  const value = $derived.by(() => {
    if (!query.data) return query.isPending ? "Loading…" : "Not available";
    const count = query.data.mode === "per_model" ? own(query.data.models).length : 0;
    return count ? `Own window for ${count} ${count === 1 ? "model" : "models"}` : MODES.find((item) => item.value === query.data?.mode)?.label;
  });
  function setWindow(model: string, window: string) {
    const { [model]: _previous, ...others } = models;
    models = window === "auto" ? others : { ...others, [model]: Number(window) };
  }
</script>

{#snippet windows(list: ModelOption[])}
  <ul class="gap-x-10 sm:columns-2">
    {#each list as model (model.value)}
      <li class="flex break-inside-avoid items-center justify-between gap-x-4 pb-2">
        <span id="claude-auto-compact-{model.value}" class="min-w-0 text-body-sm">{model.label}</span>
        <SimpleSelect class="w-36 shrink-0" aria-labelledby="claude-auto-compact-{model.value}" value={String(models[model.value] ?? "auto")} options={WINDOWS} disabled={!canManage || mutation.isPending} onValueChange={(next) => setWindow(model.value, next)} />
      </li>
    {/each}
  </ul>
{/snippet}

<DraftGuard {dirty} preserveOnSamePath />
<SettingsRow id="claude-auto-compact" label="Auto-compact" {value} {dirty} disabled={!query.data}
  error={query.isError ? "Could not load the auto-compact setting." : null} onRetry={() => void query.refetch()} retryLabel="Retry auto-compact">
  {#snippet info()}
    <p>When Claude Code shortens a long conversation to a summary.</p>
    <p>Applies with the next start on hosts with cxx 0.9.241 or newer, before what a user or a project sets.</p>
  {/snippet}
  {#if query.data}
    <EditorForm label="Auto-compact" onSave={() => mutation.mutate(draft, { onSuccess: () => adopt(draft) })} onReset={() => { if (query.data) adopt(query.data); mutation.reset(); }} {dirty} {conflict} disabled={!canManage}
      pending={mutation.isPending} saved={mutation.isSuccess} error={mutation.error}>
      <div class="space-y-2">
        <SegmentedControl label="Auto-compact mode" value={mode} options={MODES} disabled={!canManage || mutation.isPending} onChange={(next) => (mode = next)} />
        <p class="text-body-sm text-muted-foreground">{MODES.find((item) => item.value === mode)?.meaning}</p>
      </div>
      {#if mode === "per_model"}
        {@render windows(rows.filter((model) => !older.includes(model)))}
        {#if older.length}<MoreOptions label="Older models" summary={olderSet ? `${olderSet} set` : "All on Auto"}>{@render windows(older)}</MoreOptions>{/if}
      {/if}
    </EditorForm>
  {/if}
</SettingsRow>
