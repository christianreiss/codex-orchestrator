<script lang="ts">
  /**
   * An engine's own configuration as JSON: every value the fleet has no row for, or Codex's named
   * profiles. The server validates it before it is stored; a draft survives a refresh and says when
   * somebody else changed the same values.
   */
  import { untrack } from "svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import ExternalLink from "@lucide/svelte/icons/external-link";
  import { claudeSettingsKeys } from "#lib/api/claudeSettings.ts";
  import { modelPolicyQuery } from "#lib/api/model-policy.ts";
  import { nativeSettingsApi, nativeSettingsKeys, type EngineConfig } from "#lib/api/nativeSettings.ts";
  import MdPreview from "#lib/components/authoring/MdPreview.svelte";
  import { DraftGuard, EditorForm, MoreOptions, ReadOnly, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { filterModelOptions } from "#lib/components/ui/model-select/policy.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { CODEX_MODELS, REASONING_EFFORT_OPTIONS } from "#lib/constants/models.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { mergeNativeSettings, nativeSettingsOf, parseNativeSettings, sameSettings, editableProfilesOf, parseNativeProfiles, mergeNativeProfiles, kimiPoolNotes, settingsCount } from "./config-edit";

  /** `unsaved` tells the page that a draft is waiting here, for the line that folds this row away. */
  let { engine, profiles = false, open = $bindable(false), unsaved = $bindable(false) }: { engine: Engine; profiles?: boolean; open?: boolean; unsaved?: boolean } = $props();
  const policy = modelPolicyQuery(untrack(() => engine));
  const currentModels = $derived(filterModelOptions(CODEX_MODELS, policy.data));
  const sectionId = $derived(`${engine}-${profiles ? "profile" : "native"}-settings`);
  const settingsLabel = $derived(profiles ? "profiles" : "native settings");
  const label = $derived(ENGINE_META[engine].label);
  const readSettings = (settings: EngineConfig["settings"]) => profiles ? editableProfilesOf(settings)
    : settings && Object.hasOwn(settings, "native_settings") ? settings.native_settings : nativeSettingsOf(settings);
  const parse = (text: string) => profiles ? parseNativeProfiles(text) : parseNativeSettings(text);
  const references = {
    codex: { file: "config.toml", version: "0.180.0", url: "https://learn.chatgpt.com/docs/config-file/config-reference" },
    claude: { file: "settings.json", version: "2.1.358", url: "https://code.claude.com/docs/en/settings-reference" },
    grok: { file: "config.toml", version: "1.0.116", url: "https://docs.grok.com/build/settings/reference" },
    kimi: { file: "config.toml", version: "2.11.0", url: "https://moonshotai.github.io/kimi-code/en/configuration/config-files.html" },
  };
  const qc = useQueryClient();
  const query = createQuery<EngineConfig>(() => ({
    queryKey: nativeSettingsKeys.config(engine),
    queryFn: () => nativeSettingsApi.get(engine),
    enabled: $authStore.can("content.read"),
  }));
  let baseline = $state<EngineConfig | null>(null);
  let draft = $state("{}");
  let preview = $state<string | null>(null);
  let previewDraft = $state("");
  let saved = $state(false);
  const canRead = $derived($authStore.can("content.read"));
  const canManage = $derived($authStore.can("content.manage"));
  const parsed = $derived.by(() => {
    try { return { value: parse(draft), error: null }; }
    catch (e) { return { value: null, error: e instanceof Error ? e.message : "Invalid JSON" }; }
  });
  const poolNotes = $derived(engine === "kimi" && !profiles && parsed.value && !Array.isArray(parsed.value) ? kimiPoolNotes(parsed.value) : []);
  const dirty = $derived(baseline !== null && (parsed.error
    ? draft !== JSON.stringify(readSettings(baseline.settings), null, 2)
    : !sameSettings(parsed.value, readSettings(baseline.settings))));
  $effect(() => { unsaved = dirty; });
  const conflict = $derived(baseline !== null && query.data !== undefined
    && !sameSettings(readSettings(baseline.settings), readSettings(query.data.settings)) && dirty);
  const value = $derived.by(() => {
    if (!canRead) return "No access";
    if (!query.data) return query.isError ? "Not available" : "Loading…";
    if (query.data.validation_error && !profiles) return "Needs correction";
    const stored = readSettings(query.data.settings);
    const count = profiles ? (stored as unknown[]).length : settingsCount(stored as Record<string, unknown>);
    return count ? `${count} ${profiles ? "profile" : "setting"}${count === 1 ? "" : "s"}` : "None";
  });

  function load(data: EngineConfig) {
    baseline = data;
    draft = JSON.stringify(readSettings(data.settings), null, 2);
    preview = null;
    saved = false;
  }
  $effect(() => {
    const data = query.data;
    if (data && untrack(() => {
      const current = baseline;
      return !current || (!dirty && (
        data.status !== current.status || data.revision !== current.revision
        || (data.sha256 ?? null) !== (current.sha256 ?? null)
        || (data.content ?? null) !== (current.content ?? null)
        || !sameSettings(data.settings, current.settings)
        || !sameSettings(data.validation_error ?? null, current.validation_error ?? null)
      ));
    })) untrack(() => load(data));
  });
  /** `true` stores the draft, `false` only validates it. */
  const mutation = createMutation(() => ({
    mutationFn: async (save: boolean) => {
      const submitted = draft;
      const value = parse(submitted);
      if (!baseline) throw new Error("Load the saved settings before continuing.");
      const latest = await nativeSettingsApi.get(engine);
      qc.setQueryData(nativeSettingsKeys.config(engine), latest);
      const settings = profiles
        ? mergeNativeProfiles(baseline.settings ?? {}, latest.settings ?? {}, value as ReturnType<typeof parseNativeProfiles>)
        : mergeNativeSettings(baseline.settings ?? {}, latest.settings ?? {}, value as ReturnType<typeof parseNativeSettings>);
      const rendered = await nativeSettingsApi.render(engine, settings);
      if (!save) return { submitted, rendered, stored: null };
      const stored = await nativeSettingsApi.store(engine, settings, latest.sha256 ?? null, latest.revision);
      return { submitted, rendered, stored };
    },
    onSuccess: ({ submitted, rendered, stored }) => {
      if (stored) {
        baseline = stored;
        draft = JSON.stringify(readSettings(stored.settings), null, 2);
        qc.setQueryData(nativeSettingsKeys.config(engine), stored);
        void qc.invalidateQueries({ queryKey: ["settings"] });
        if (engine === "claude") void qc.invalidateQueries({ queryKey: claudeSettingsKeys.config() });
      }
      preview = profiles
        ? (rendered.profiles ?? []).map(p => `# ${p.name}.config.toml\n${p.content}`).join("\n") || "No profile files"
        : (stored ?? rendered).content;
      previewDraft = stored ? draft : submitted;
      saved = stored !== null;
    },
  }));
  const checking = $derived(mutation.isPending && mutation.variables === false);
  // A conflict says its own sentence, with the way out.
  const failure = $derived(mutation.isError && !conflict ? mutation.error : null);
  const refused = $derived(mutation.variables === false ? failure : null);
</script>

<DraftGuard {dirty} preserveOnSamePath />
<SettingsRow id={sectionId} label={profiles ? "Profiles" : "Native settings"} description={profiles ? "Named sets of settings, started with cdx <name>." : `Any other ${references[engine].file} value, as JSON.`} {value} {dirty} bind:open>
  {#snippet info()}
    {#if profiles}
      <p>A JSON array. Each entry takes name, model, model_reasoning_effort and native_settings; without a model or an effort it follows the defaults.</p>
      <p>A removed entry disappears from the hosts with their next sync.</p>
    {:else}
      <p>Model, effort and every value with its own row win over what is set here.</p>
      <p>Deprecated and unsupported values are refused. System and enterprise policy files are separate.</p>
    {/if}
  {/snippet}
  {#if !canRead}
    <StateBlock state="denied" capability="content.read" />
  {:else if query.isPending}
    <StateBlock state="loading" rows={3} message="Loading {label} {settingsLabel}" />
  {:else}
    {#if query.isError}
      <StateBlock state={baseline ? "stale" : "error"} cause={query.error} message={`Could not load settings: ${query.error.message}`} description={baseline ? "Showing the last loaded settings." : undefined} onRetry={() => void query.refetch()} retryLabel="Retry {settingsLabel}" />
    {/if}
    {#if baseline}
      {#if !canManage}<ReadOnly needs="content.manage" />{/if}
      <EditorForm label="{label} {settingsLabel}" saveLabel="Save {settingsLabel}" onSave={() => mutation.mutate(true)} onReset={() => { mutation.reset(); if (query.data) load(query.data); }}
        dirty={dirty && !checking} valid={!parsed.error} {conflict} disabled={!canManage || query.isError} pending={mutation.isPending && !checking} {saved} error={refused ? null : failure}>
        <div class="space-y-2">
          <Textarea id={`${sectionId}-json`} aria-label="{label} {settingsLabel} JSON" class="min-h-48 p-3 font-mono text-caption disabled:opacity-70"
            bind:value={draft} spellcheck={false} readonly={!canManage} disabled={mutation.isPending} aria-busy={mutation.isPending}
            aria-invalid={Boolean(parsed.error || mutation.isError || (!dirty && baseline.validation_error))} aria-describedby={`${sectionId}-feedback`}
            oninput={() => { if (mutation.isError) mutation.reset(); saved = false; }} />
          <div id={`${sectionId}-feedback`} class="space-y-1 text-body-sm empty:hidden" role="status">
            {#if checking}<p class="text-muted-foreground">Validating…</p>{:else}
              {#if baseline.validation_error}<p class="text-destructive">Saved configuration is invalid: {baseline.validation_error.message}</p>{/if}
              {#if parsed.error}<p class="text-destructive">{parsed.error}</p>{/if}
              {#if refused}<p role="alert" class="text-destructive">{refused.message}</p>{/if}
              {#each poolNotes as note (note)}<p class="text-warning">{note}</p>{/each}
              {#if baseline.status === "missing" && !dirty}<p class="text-muted-foreground">No fleet configuration saved yet.</p>{/if}
            {/if}
          </div>
          <a class="inline-flex items-center gap-1 rounded-sm text-body-sm font-medium outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring" href={references[engine].url} target="_blank" rel="noreferrer">{label} {references[engine].version} settings<ExternalLink class="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" /></a>
        </div>
        {#snippet more()}
          <Button type="button" variant="ghost" size="sm" onclick={() => mutation.mutate(false)} aria-busy={checking} disabled={Boolean(parsed.error) || conflict || mutation.isPending || query.isError}>{checking ? "Validating…" : "Validate and preview"}</Button>
        {/snippet}
      </EditorForm>
      {#if preview !== null && previewDraft === draft}
        <div class="space-y-2">
          <h4 class="text-body-sm font-medium">Validated configuration</h4>
          <MdPreview body={preview} class="max-h-96" />
        </div>
      {/if}
      {#if profiles}
        <MoreOptions label="Example and current models">
          <MdPreview json={[{ name: "review", model: "gpt-6.1-sol", model_reasoning_effort: "high", native_settings: { service_tier: "priority" } }]} />
          <p class="text-body-sm text-muted-foreground">Models: {currentModels.map((model) => model.value).join(", ")}</p>
          <p class="text-body-sm text-muted-foreground">Effort: {REASONING_EFFORT_OPTIONS.map((effort) => effort.value).join(", ")}, as far as the model has it.</p>
        </MoreOptions>
      {:else if engine === "claude"}
        <MoreOptions label="Values that need a newer Claude Code">
          <ul class="space-y-2 text-body-sm text-muted-foreground">
            <li>sandbox.allowNestedUserNamespaces requires Claude Code 2.1.305. It defaults to false. True lets sandboxed commands escape the sandbox, so protected paths and credentials are no longer a security boundary.</li>
            <li>permissions.blockWritesOutsideWorkingDirectories requires Claude Code 2.1.314, also for an explicit false. True blocks Write, Edit and NotebookEdit outside the working directories in every permission mode.</li>
            <li>permissions.denyInsteadOfPrompting requires Claude Code 2.1.319, also for an explicit false. True denies calls that would wait for approval. False does not override true from another settings scope.</li>
            <li>sandbox.credentials.preset requires Claude Code 2.1.341, sandbox.allowNewRepositories 2.1.346.</li>
            <li>sandbox.filesystem.ask requires Claude Code 2.1.354. It closes the listed paths to sandboxed commands until someone approves them on the host.</li>
            <li>sandbox.network.allowLocalPorts (macOS) requires Claude Code 2.1.352.</li>
            <li>Desktop-only sshHostCommands is configured in Claude Desktop.</li>
          </ul>
        </MoreOptions>
      {/if}
    {/if}
  {/if}
</SettingsRow>
