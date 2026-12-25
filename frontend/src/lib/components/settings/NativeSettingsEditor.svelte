<script lang="ts">
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { modelPolicyQuery } from '#lib/api/model-policy.ts';
  import { filterModelOptions } from '#lib/components/ui/model-select/policy.ts';
  import { untrack } from "svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { CODEX_MODELS, REASONING_EFFORT_OPTIONS } from "#lib/constants/models.ts";
  import { nativeSettingsApi, nativeSettingsKeys, type EngineConfig } from "#lib/api/nativeSettings.ts";
  import { claudeSettingsKeys } from "#lib/api/claudeSettings.ts";
  import { mergeNativeSettings, nativeSettingsOf, parseNativeSettings, sameSettings, editableProfilesOf, parseNativeProfiles, mergeNativeProfiles, kimiPoolNotes } from "./config-edit";

  let { engine, profiles = false }: { engine: Engine; profiles?: boolean } = $props();
  const policy = modelPolicyQuery(untrack(() => engine));
  const currentModels = $derived(filterModelOptions(CODEX_MODELS, policy.data));
  const sectionId = $derived(`${engine}-${profiles ? "profile" : "native"}-settings`);
  const settingsLabel = $derived(profiles ? "profiles" : "native settings");
  const readSettings = (settings: EngineConfig["settings"]) => profiles ? editableProfilesOf(settings)
    : settings && Object.hasOwn(settings, "native_settings") ? settings.native_settings : nativeSettingsOf(settings);
  const parse = (text: string) => profiles ? parseNativeProfiles(text) : parseNativeSettings(text);
  const references = {
    codex: { version: "0.180.0", url: "https://learn.chatgpt.com/docs/config-file/config-reference" },
    claude: { version: "2.1.358", url: "https://code.claude.com/docs/en/settings-reference" },
    grok: { version: "1.0.116", url: "https://docs.grok.com/build/settings/reference" },
    kimi: { version: "2.11.0", url: "https://moonshotai.github.io/kimi-code/en/configuration/config-files.html" },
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
  let error = $state<string | null>(null);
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
  const conflict = $derived(baseline !== null && query.data !== undefined
    && !sameSettings(readSettings(baseline.settings), readSettings(query.data.settings)) && dirty);

  function load(data: EngineConfig) {
    baseline = data;
    draft = JSON.stringify(readSettings(data.settings), null, 2);
    preview = null;
    error = null;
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
        toast.success(stored.change === "unchanged" ? "No changes to save" : "Native settings saved");
      }
      preview = profiles
        ? (rendered.profiles ?? []).map(p => `# ${p.name}.config.toml\n${p.content}`).join("\n") || "No profile sidecars"
        : (stored ?? rendered).content;
      previewDraft = stored ? draft : submitted;
      error = null;
      saved = stored !== null;
    },
    onError: (e) => { error = e instanceof Error ? e.message : "Could not validate or save settings"; },
  }));
  async function reload() {
    const result = await query.refetch();
    if (result.data && !result.error) load(result.data);
  }
</script>
<DraftGuard {dirty} />

<section id={sectionId} class="border-t py-5" aria-labelledby={`${sectionId}-heading`}>
  <h3 id={`${sectionId}-heading`} class="text-body-sm font-semibold">{ENGINE_META[engine].label} {settingsLabel}</h3>
  <p class="mt-1 max-w-3xl text-body-sm text-muted-foreground">
    {#if profiles}
      Create or remove named profiles with a JSON array. Each entry accepts name, model, model_reasoning_effort and native_settings.
      Omit model and effort (or use null) to inherit. Removing an entry removes its managed profile sidecar on the next sync.
    {:else}
      Add native user settings as a JSON object. System and enterprise policy files have separate scopes.
    Validation rejects deprecated or unsupported values.
    Model and effort use the controls above; existing fleet controls take precedence for settings they own.
    {/if}
  </p>
  {#if engine === "claude" && !profiles}
    <p class="mt-2 max-w-3xl text-body-sm text-muted-foreground">
      sandbox.allowNestedUserNamespaces requires Claude Code 2.1.305 or newer. It defaults to false.
      Setting it to true lets sandboxed commands escape the sandbox; protected paths and credentials are no longer a security boundary.
      permissions.blockWritesOutsideWorkingDirectories requires Claude Code 2.1.314 or newer, including an explicit false.
      Set true to block Write, Edit and NotebookEdit outside working directories in every permission mode.
      permissions.denyInsteadOfPrompting requires Claude Code 2.1.319 or newer, including an explicit false.
      Set true to deny calls that would wait for approval; it stays unset by default. False does not override true from another settings scope.
      sandbox.credentials.preset requires Claude Code 2.1.341 or newer; sandbox.allowNewRepositories requires 2.1.346 or newer.
      sandbox.filesystem.ask requires Claude Code 2.1.354 or newer. It closes the listed paths to sandboxed commands until someone approves them on the host.
      sandbox.network.allowLocalPorts (macOS) requires 2.1.352 or newer.
      Desktop-only sshHostCommands is configured in Claude Desktop.
    </p>
  {/if}
  <p class="mt-1 text-caption text-muted-foreground">
    Reference: <a class="underline underline-offset-2" href={references[engine].url} target="_blank" rel="noreferrer">{ENGINE_META[engine].label} {references[engine].version} settings</a>
  </p>
  {#if profiles}
    <details class="mt-2 text-caption text-muted-foreground">
      <summary class="cursor-pointer">Profile example and current choices</summary>
      <pre class="mt-2 overflow-auto">{JSON.stringify([{ name: "review", model: "gpt-6.1-sol", model_reasoning_effort: "high", native_settings: { service_tier: "priority" } }], null, 2)}</pre>
      <p class="mt-2">Models: {currentModels.map(m => m.value).join(", ")}</p>
      <p>Effort: {REASONING_EFFORT_OPTIONS.map(e => e.value).join(", ")}. Availability depends on the model.</p>
    </details>
  {/if}
  {#if !canRead}
    <p class="mt-3 text-body-sm text-muted-foreground">Your role needs content.read to view native settings.</p>
  {:else if query.isPending}
    <div class="mt-3"><StateBlock state="loading" rows={3} message="Loading native settings" /></div>
  {:else}
    {#if query.isError}
      <div class="mt-3"><StateBlock state={baseline ? "stale" : "error"} cause={query.error} message={`Could not load settings: ${query.error.message}.`} description={baseline ? "Showing the last loaded settings." : undefined} /></div>
    {/if}
    {#if baseline}
      <div class="mt-3 space-y-2">
        <label for={`${sectionId}-json`} class="block text-caption font-medium">{ENGINE_META[engine].label} {settingsLabel} JSON</label>
        <Textarea id={`${sectionId}-json`} class="min-h-48 max-w-[56rem] p-3 font-mono text-caption disabled:opacity-70"
          bind:value={draft} spellcheck={false} readonly={!canManage} disabled={mutation.isPending} aria-busy={mutation.isPending}
          aria-invalid={Boolean(parsed.error || error || (!dirty && baseline.validation_error))} aria-describedby={`${sectionId}-feedback`}
          oninput={() => { error = null; saved = false; }} />
        <div id={`${sectionId}-feedback`} class="text-body-sm" role="status" aria-live="polite">
          {#if mutation.isPending}
            <p class="text-muted-foreground">{mutation.variables ? "Saving…" : "Validating…"}</p>
          {:else}
            {#if baseline.validation_error}
              <p class="text-destructive">Saved configuration is invalid: {baseline.validation_error.message} Correct the saved values, then validate and save. Your draft is retained.</p>
            {/if}
            {#if parsed.error}<p class="text-destructive">{parsed.error}</p>{/if}
            {#if error}<p role="alert" class="text-destructive">{error}</p>{/if}
            {#each poolNotes as note (note)}<p class="text-warning-muted-foreground">{note}</p>{/each}
            {#if conflict}<p class="text-warning-muted-foreground">Native settings changed elsewhere. Your draft is kept; copy it before loading the saved settings.</p>{/if}
            {#if !error && !parsed.error && !conflict && !baseline.validation_error}
              <p class="text-muted-foreground">{dirty ? "Unsaved changes" : saved ? "Saved" : baseline.status === "missing" ? "No fleet configuration saved yet" : "Saved settings loaded"}</p>
            {/if}
          {/if}
        </div>
      </div>
    {/if}
    <div class="mt-3 flex flex-wrap gap-2">
      <Button variant="outline" size="sm" onclick={() => mutation.mutate(false)} aria-busy={mutation.isPending && mutation.variables === false} disabled={!baseline || Boolean(parsed.error) || conflict || mutation.isPending || query.isError}>{mutation.isPending && mutation.variables === false ? "Validating…" : "Validate and preview"}</Button>
      <Button size="sm" onclick={() => mutation.mutate(true)} aria-busy={mutation.isPending && mutation.variables === true} disabled={!canManage || !dirty || Boolean(parsed.error) || conflict || mutation.isPending || query.isError}>{mutation.isPending && mutation.variables === true ? "Saving…" : `Save ${settingsLabel}`}</Button>
      <Button variant="outline" size="sm" onclick={() => void reload()} disabled={query.isFetching || mutation.isPending}>{dirty ? "Discard draft and reload" : `Reload ${settingsLabel}`}</Button>
    </div>
    {#if !canManage}<p class="mt-2 text-caption text-muted-foreground">Read-only: saving requires content.manage.</p>{/if}
    {#if preview !== null && previewDraft === draft}
      <details open class="mt-4 min-w-0">
        <summary class="cursor-pointer text-body-sm font-medium">Validated configuration preview</summary>
        <pre class="mt-2 max-h-96 overflow-auto rounded-md border bg-muted p-3 text-caption">{preview}</pre>
      </details>
    {/if}
  {/if}
</section>
