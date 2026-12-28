<script lang="ts">
  /** The page's settings in a side sheet: whether agents report, where reports go, and what the server checks and publishes by itself. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { EditorForm, rowReport, SettingsGroup, SettingsRow, type RowReport } from "#lib/components/page/index.ts";
  import ModuleOptions from "#lib/components/settings/ModuleOptions.svelte";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { feedbackApi, feedbackKeys, type FeedbackConfiguration } from "#lib/api/feedback.ts";
  import { engineLabel, isEngine, type Engine } from "#lib/constants/engines.ts";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";

  type Props = { open: boolean; canManage: boolean; /** Undefined while it is not known. */ reporting: boolean | undefined; report: RowReport; onReporting: (enabled: boolean) => void };
  let { open = $bindable(), canManage, reporting, report, onReporting }: Props = $props();

  type Change = Partial<Pick<FeedbackConfiguration, "mode" | "auto_publish" | "runner_enabled" | "engine" | "model">>;
  type Row = "mode" | "checks" | "github" | "publish";
  const client = useQueryClient();
  const query = createQuery(() => ({ queryKey: feedbackKeys.configuration, queryFn: feedbackApi.configuration }));
  const config = $derived(query.data);

  /** The row the last save belongs to: its result stands there. */
  let row = $state<Row | null>(null);
  const save = createMutation(() => ({
    mutationFn: ({ change = {}, access = {} }: { change?: Change; access?: { token?: string; disconnect?: boolean } }) => {
      if (!config) throw new Error("The feedback settings are not loaded yet");
      const { mode, auto_publish, runner_enabled, engine, model } = { ...config, ...change };
      return feedbackApi.saveConfiguration({ expected_revision: config.revision, config: { mode, auto_publish, runner_enabled, engine, model }, ...access });
    },
    onSuccess: (result) => {
      client.setQueryData(feedbackKeys.configuration, result);
      if (row === "checks") resetChecks();
      if (row === "github") { token = ""; askDisconnect = false; }
      if (row === "publish") askPublish = false;
      void client.invalidateQueries({ queryKey: ["agents"] });
      void client.invalidateQueries({ queryKey: feedbackKeys.all });
    },
    // Somebody else may have saved meanwhile: the next try starts from what is stored now.
    onError: () => void query.refetch(),
  }));
  function store(target: Row, change?: Change, access?: { token?: string; disconnect?: boolean }) {
    row = target;
    save.mutate({ change, access });
  }
  const result = (target: Row) => (row === target ? rowReport(save) : { pending: false, saved: false, error: null });
  const locked = $derived(!canManage || !config || save.isPending);

  // Automatic checks need an engine and a model. Turning them on without one opens the choice first.
  let checksOpen = $state(false);
  let turnOn = $state(false);
  let edited = $state<{ engine: Engine | null; model: string } | null>(null);
  const checks = $derived(edited ?? { engine: config?.engine ?? null, model: config?.model ?? "" });
  const checksDirty = $derived(Boolean(config) && (checks.engine !== config?.engine || checks.model.trim() !== (config?.model ?? "")));
  const complete = $derived(Boolean(checks.engine && checks.model.trim()));
  function resetChecks() { edited = null; turnOn = false; }
  function toggleChecks(next: boolean) {
    if (!next) return store("checks", { runner_enabled: false });
    if (config?.engine && config.model) return store("checks", { runner_enabled: true });
    turnOn = true;
    checksOpen = true;
  }
  // Engines switched on for the fleet; a stored one that was switched off since stays readable as the current value.
  const fleet = useFleetEngines();
  const engines = $derived<Engine[]>(config?.engine && isEngine(config.engine) && !$fleet.isEnabled(config.engine) ? [...$fleet.enabled, config.engine] : $fleet.enabled);

  let token = $state("");
  let askDisconnect = $state(false);
  let askPublish = $state(false);
  const github = $derived(config?.mode === "user");
</script>

<ModuleOptions title="Feedback" {open} onClose={() => (open = false)} label="Enable agent reports" description={`Agents may report bugs and ideas about ${PRODUCT_NAME}`} enabled={reporting} {report} needs={canManage ? false : "feedback.manage"} onToggle={onReporting}>
  {#snippet info()}<p>Agents learn about a change on their next sync. Reports already here stay, and people can always add one.</p>{/snippet}

  <SettingsGroup title="Destination" hideTitle loading={query.isPending ? "Loading where reports go" : false} rows={1} failed={query.isError && !config ? { message: query.error.message, cause: query.error, onRetry: () => void query.refetch() } : null}>
    {#if config}
      <SettingsRow label="Reports go to" labelFor="feedback-mode" {...result("mode")}>
        {#snippet info()}<p>Every report is kept here first. With GitHub, the server can also compare it with known issues of the public project and publish what is new.</p>{/snippet}
        {#snippet note()}{#if github}<a class="link break-all text-body-sm" href="https://github.com/{config.repository}/issues" target="_blank" rel="noreferrer">{config.repository}</a>{/if}{/snippet}
        {#snippet control()}<SimpleSelect id="feedback-mode" aria-label="Reports go to" disabled={locked} bind:value={() => config.mode, (mode) => store("mode", { mode: mode as FeedbackConfiguration["mode"] })} options={[{ value: "source_developer", label: "Only this inbox" }, { value: "user", label: "This inbox and GitHub" }]} />{/snippet}
      </SettingsRow>
    {/if}
    {#if config && github}
      <SettingsRow label="Automatic checks" description="The server looks for known issues and repeats API tests" expandable bind:open={checksOpen} dirty={checksDirty} {...result("checks")} error={checksOpen ? null : result("checks").error}>
        {#snippet info()}<p>Uses the chosen provider account and its quota: one check at a time, up to five minutes each.</p><p>What the server cannot reproduce, such as a problem in the console or on one host, stays open.</p>{/snippet}
        {#snippet note()}
          {#if config.runner_enabled && reporting === false}<p class="text-body-sm text-warning">Paused while agent reports are off</p>
          {:else if config.runner_enabled && config.engine && !checksOpen}<p class="text-body-sm text-muted-foreground">{engineLabel(config.engine)} · {config.model}</p>{/if}
        {/snippet}
        {#snippet control()}<Switch aria-label="Automatic checks" disabled={locked} bind:checked={() => config.runner_enabled, toggleChecks} />{/snippet}
        <EditorForm label="Automatic checks" dirty={checksDirty || (turnOn && complete)} valid={complete || !config.runner_enabled && !turnOn} disabled={locked} pending={result("checks").pending} error={result("checks").error} saveLabel={turnOn ? "Turn on checks" : "Save"} onSave={() => store("checks", { engine: checks.engine, model: checks.model.trim() || null, ...(turnOn ? { runner_enabled: true } : {}) })} onReset={resetChecks}>
          <div class="grid gap-4 sm:grid-cols-2">
            <FormField id="feedback-engine" label="Engine" error={checks.model.trim() && !checks.engine ? "Choose the engine that checks." : undefined}>
              {#snippet children({ describedBy, invalid })}<SimpleSelect id="feedback-engine" aria-label="Engine" aria-describedby={describedBy} aria-invalid={invalid} class="w-full" disabled={locked} bind:value={() => checks.engine ?? "", (engine) => (edited = { ...checks, engine: (engine || null) as Engine | null })} options={[{ value: "", label: "Choose an engine" }, ...engines.map((engine) => ({ value: engine, label: engineLabel(engine) }))]} />{/snippet}
            </FormField>
            <FormField id="feedback-model" label="Model" error={checks.engine && !checks.model.trim() ? "Name the model that checks." : undefined}>
              {#snippet children({ describedBy, invalid })}<Input id="feedback-model" disabled={locked} placeholder="One this engine offers" aria-describedby={describedBy} aria-invalid={invalid} bind:value={() => checks.model, (model) => (edited = { ...checks, model })} />{/snippet}
            </FormField>
          </div>
        </EditorForm>
      </SettingsRow>

      <SettingsRow label="GitHub access" value={config.token_configured ? "Token stored" : "Not connected"} dirty={token.trim() !== ""} {...result("github")} error={null}>
        {#snippet info()}<p>A classic personal access token with the scope public_repo. That scope can also write to public code; it is used only for issues and comments.</p>{/snippet}
        <EditorForm label="GitHub access" dirty={token.trim() !== ""} disabled={locked} pending={result("github").pending} error={askDisconnect ? null : result("github").error} saveLabel="Store token" onSave={() => store("github", undefined, { token: token.trim() })} onReset={() => (token = "")}>
          <FormField id="feedback-github-token" label="GitHub token"><Input id="feedback-github-token" type="password" autocomplete="new-password" disabled={locked} bind:value={token} placeholder={config.token_configured ? "A new token replaces the stored one" : "Paste a classic token"} /></FormField>
          {#snippet more()}{#if config.token_configured}<Button type="button" variant="ghost" size="sm" class="ml-auto text-destructive hover:text-destructive" disabled={locked} onclick={() => { save.reset(); askDisconnect = true; }}>Remove token…</Button>{/if}{/snippet}
        </EditorForm>
      </SettingsRow>

      <SettingsRow label="Publish automatically" labelFor="feedback-publish" description="Checked reports become public GitHub issues" {...result("publish")} error={askPublish ? null : result("publish").error}>
        {#snippet info()}<p>Useful comments are published too. Reports from an old version wait for an update and a retest, incomplete checks stay here.</p><p>Turning it off stops new posts. What is public stays public.</p>{/snippet}
        {#snippet control()}<Switch id="feedback-publish" aria-label="Publish automatically" disabled={locked} bind:checked={() => config.auto_publish, (next) => { if (next) { save.reset(); askPublish = true; } else store("publish", { auto_publish: false }); }} />{/snippet}
      </SettingsRow>
    {/if}
  </SettingsGroup>
</ModuleOptions>

<ConfirmDialog
  bind:open={askPublish}
  title="Publish reports automatically?"
  description="Checked reports and useful comments become public in {config?.repository ?? "the project"} on GitHub. What is published stays public."
  confirmLabel="Publish automatically"
  busy={result("publish").pending}
  error={result("publish").error}
  onConfirm={() => store("publish", { auto_publish: true })}
/>
<ConfirmDialog
  bind:open={askDisconnect}
  title="Remove the GitHub token?"
  description="Checks and posts on GitHub stop until a new token is stored."
  confirmLabel="Remove token"
  destructive
  busy={result("github").pending}
  error={result("github").error}
  onConfirm={() => store("github", undefined, { disconnect: true })}
/>
