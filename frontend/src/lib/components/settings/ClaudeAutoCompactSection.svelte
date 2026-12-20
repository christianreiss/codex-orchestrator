<script lang="ts">
  /**
   * Fleet auto-compact for Claude Code. clx puts the choice into its
   * --settings overlay, which outranks user and project settings
   * (docs/interface-clx.md, "Auto-compact").
   */
  import { authStore } from "#lib/stores/auth.ts";
  import { ChoiceCard } from "#lib/components/ui/choice-card/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SaveState, StateBlock } from "#lib/components/page/index.ts";
  import { CLAUDE_MODEL_OPTIONS } from "#lib/constants/models.ts";
  import { modelPolicyQuery } from "#lib/api/model-policy.ts";
  import { filterModelOptions } from "#lib/components/ui/model-select/policy.ts";
  import { claudeAutoCompactQuery, claudeAutoCompactMutation, type ClaudeAutoCompactValue } from "#lib/api/settings.ts";

  const MODES = [
    { value: "auto", label: "Auto for every model", explanation: "Each model compacts at the window Claude Code tunes for it, whatever a user or project set." },
    { value: "per_model", label: "Per model", explanation: "Auto for every model, except the ones you set below." },
    { value: "unmanaged", label: "Leave to each user", explanation: "The fleet sets nothing. /autocompact and settings.json on each host decide, and Claude Code may ask each account whether to lower the window." },
  ] as const;
  const WINDOWS = [
    { value: "auto", label: "Auto" },
    ...[200, 300, 400, 500, 600, 700, 800, 900].map((k) => ({ value: String(k * 1000), label: `${k}k tokens` })),
    { value: "1000000", label: "1M tokens" },
  ];

  const query = claudeAutoCompactQuery();
  const mutation = claudeAutoCompactMutation();
  const canManage = $derived($authStore.can("settings.manage"));

  let draft = $state<ClaudeAutoCompactValue>({ mode: "auto", models: {} });
  // Mythos rows appear while the gate is open, or while the setting already names the model.
  // Only the gate filters here: every other row stays editable, latest-only or not.
  const policy = modelPolicyQuery("claude");
  const rows = $derived(filterModelOptions(CLAUDE_MODEL_OPTIONS, policy.data ? { ...policy.data, latest_only: false } : undefined, Object.keys(draft.models)));
  let dirty = $state(false);
  let saved = $state(false);
  $effect(() => {
    if (query.data && !dirty) draft = { mode: query.data.mode, models: { ...query.data.models } };
  });

  const windowOf = (model: string) => {
    const value = draft.models[model];
    return value === undefined ? "auto" : String(value);
  };
  function setMode(mode: ClaudeAutoCompactValue["mode"]) {
    draft = { ...draft, mode };
    dirty = true;
    saved = false;
  }
  function setWindow(model: string, value: string) {
    const models = { ...draft.models };
    if (value === "auto") delete models[model];
    else models[model] = Number(value);
    draft = { ...draft, models };
    dirty = true;
    saved = false;
  }
  async function save() {
    await mutation.mutateAsync({ mode: draft.mode, models: draft.mode === "per_model" ? draft.models : {} });
    dirty = false;
    saved = true;
  }
</script>

<section id="claude-auto-compact" class="scroll-mt-20 border-t pt-3" aria-labelledby="claude-auto-compact-heading">
  <h3 id="claude-auto-compact-heading" class="text-body font-medium">Auto-compact</h3>
  <p class="mb-3 mt-0.5 max-w-3xl text-body-sm text-muted-foreground">
    When Claude Code summarizes a long conversation. Applies at the next launch on hosts with clx 0.9.241 or newer.
  </p>
  {#if query.isError}
    <StateBlock state="error" cause={query.error} message="Could not load the auto-compact setting." onRetry={() => void query.refetch()} retryLabel="Retry auto-compact" />
  {:else}
    <fieldset disabled={!canManage || !query.data || mutation.isPending} class="grid max-w-3xl gap-3">
      <legend class="sr-only">Auto-compact mode</legend>
      <div role="radiogroup" aria-labelledby="claude-auto-compact-heading" class="grid gap-2 md:grid-cols-3">
        {#each MODES as option (option.value)}
          <ChoiceCard title={option.label} description={option.explanation} checked={draft.mode === option.value} onSelect={() => setMode(option.value)} />
        {/each}
      </div>
      {#if draft.mode === "per_model"}
        <div class="divide-y border-y border-border">
          {#each rows as model (model.value)}
            <div class="flex flex-wrap items-center justify-between gap-2 py-2">
              <span id={`claude-auto-compact-${model.value}`} class="text-body-sm">{model.label} <span class="font-mono text-caption text-muted-foreground">{model.value}</span></span>
              <SimpleSelect
                class="w-40"
                aria-labelledby={`claude-auto-compact-${model.value}`}
                value={windowOf(model.value)}
                options={WINDOWS}
                onValueChange={(value) => setWindow(model.value, value)}
              />
            </div>
          {/each}
        </div>
      {/if}
      {#if !canManage}
        <p class="text-body-sm text-muted-foreground">Your role needs settings.manage to change this.</p>
      {/if}
      <div class="flex items-center gap-3">
        <Button size="sm" onclick={() => void save().catch(() => undefined)} disabled={!dirty || !canManage || mutation.isPending}>
          {mutation.isPending ? "Saving…" : "Save auto-compact"}
        </Button>
        <SaveState pending={mutation.isPending} error={mutation.error} {dirty} {saved} />
      </div>
    </fieldset>
  {/if}
</section>
