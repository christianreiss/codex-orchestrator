<script lang="ts">
  /**
   * What the fleet writes into Claude Code's settings.json: permission mode and rules in the options
   * everybody sees; environment, hooks, status line and the preview in the "Expert" part. One row each
   * with its own draft. A save changes only the values edited in that row and keeps everything else in
   * the document, also what somebody else saved meanwhile.
   */
  import { untrack, type Snippet } from "svelte";
  import { createQuery, createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { claudeSettingsApi, claudeSettingsKeys } from "#lib/api/claudeSettings.ts";
  import type { ClaudeConfigResponse, ClaudeConfigSettings } from "#lib/api/types.ts";
  import HooksEditor, { type HooksMap } from "#lib/components/authoring/HooksEditor.svelte";
  import KeyValueList, { type KeyValueRow } from "#lib/components/authoring/KeyValueList.svelte";
  import MdPreview from "#lib/components/authoring/MdPreview.svelte";
  import RepeatableList from "#lib/components/authoring/RepeatableList.svelte";
  import { DraftGuard, EditorForm, ReadOnly, SettingsGroup, SettingsRow, StateBlock } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { CLAUDE_PERMISSION_MODES, DEFAULT_CLAUDE_PERMISSION_MODE } from "#lib/constants/models.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { mergeFormSettings, sameSettings, hasAdvancedHooks } from "./config-edit";

  /** `children`: more rows of the options. `expert`: draws the "Expert" part around the rows it is given, which hold a draft when `unsaved`. */
  let { children, expert }: { children?: Snippet; expert: Snippet<[rows?: Snippet, unsaved?: boolean]> } = $props();

  type Part = "permissionMode" | "permissions" | "env" | "hooks" | "statusLine";
  const EXPERT_PARTS: Part[] = ["env", "hooks", "statusLine"];
  const PARTS: Part[] = ["permissionMode", "permissions", ...EXPERT_PARTS];
  const MODE_MEANING: Record<string, string> = {
    auto: "Tool calls run without asking, after a safety check in the background.",
    manual: "Claude asks before it uses a tool.",
    default: "Claude asks before it uses a tool.",
    acceptEdits: "Edits to files run without asking; everything else asks.",
    plan: "Claude reads and plans, and changes nothing.",
    dontAsk: "Claude never asks: what no rule allows is denied.",
    bypassPermissions: "Everything runs without asking and without a check.",
  };

  const qc = useQueryClient();
  const query = createQuery<ClaudeConfigResponse>(() => ({
    queryKey: claudeSettingsKeys.config(),
    queryFn: () => claudeSettingsApi.get(),
    enabled: $authStore.can("content.read"),
  }));
  const canManage = $derived($authStore.can("content.manage"));
  const stored = $derived(query.data?.settings ?? {});

  let permissionMode = $state(DEFAULT_CLAUDE_PERMISSION_MODE);
  let allow = $state<string[]>([]);
  let ask = $state<string[]>([]);
  let deny = $state<string[]>([]);
  let env = $state<KeyValueRow[]>([]);
  let hooks = $state<HooksMap>({});
  let statusLineCommand = $state("");
  /** The document each row's draft started from, and the values its fields held then. */
  let base = $state.raw<Partial<Record<Part, ClaudeConfigSettings>>>({});
  let initial = $state.raw<Partial<Record<Part, ClaudeConfigSettings>>>({});

  function hooksFromConfig(raw: ClaudeConfigSettings["hooks"]): HooksMap {
    return Object.fromEntries(Object.entries(raw ?? {}).map(([event, entries]) => [event, (entries ?? []).map((entry) => {
      // `hooks` is the shape Claude Code accepts; `commands` is the old fleet shape, still read so that a save rewrites it correctly.
      const commands = Array.isArray(entry.hooks)
        ? entry.hooks.filter((hook) => hook?.type === "command" && typeof hook.command === "string").map((hook) => hook.command)
        : Array.isArray(entry.commands) ? entry.commands.map(String) : [];
      return { ...(entry.matcher ? { matcher: String(entry.matcher) } : {}), hooks: commands.map((command) => ({ type: "command" as const, command })) };
    })]));
  }

  function load(part: Part, settings: ClaudeConfigSettings) {
    if (part === "permissionMode") permissionMode = settings.permissionMode || DEFAULT_CLAUDE_PERMISSION_MODE;
    if (part === "permissions") [allow, ask, deny] = [[...(settings.permissions?.allow ?? [])], [...(settings.permissions?.ask ?? [])], [...(settings.permissions?.deny ?? [])]];
    if (part === "env") env = Object.entries(settings.env ?? {}).map(([key, value]) => ({ key, value: String(value ?? "") }));
    if (part === "hooks") hooks = hooksFromConfig(settings.hooks);
    if (part === "statusLine") statusLineCommand = typeof settings.statusLine?.command === "string" ? settings.statusLine.command : "";
    base = { ...base, [part]: settings };
    initial = { ...initial, [part]: build(part) };
  }

  /** One row's fields as they are stored; an empty block is left out. */
  function build(part: Part): ClaudeConfigSettings {
    if (part === "permissionMode") return { permissionMode };
    if (part === "permissions") {
      const rules = Object.entries({ allow, ask, deny }).map(([kind, list]) => [kind, list.filter((rule) => rule.trim())] as const).filter(([, list]) => list.length);
      return rules.length ? { permissions: Object.fromEntries(rules) } : {};
    }
    if (part === "env") {
      const named = env.filter((row) => row.key.trim());
      return named.length ? { env: Object.fromEntries(named.map((row) => [row.key.trim(), row.value])) } : {};
    }
    if (part === "hooks") {
      const events = Object.entries(hooks).map(([event, rows]) => [event, rows.map((row) => ({
        ...(row.matcher?.trim() ? { matcher: row.matcher.trim() } : {}), hooks: row.hooks.filter((hook) => hook.command.trim()),
      })).filter((row) => row.hooks.length)] as const).filter(([, rows]) => rows.length);
      return events.length ? { hooks: Object.fromEntries(events) } : {};
    }
    // Claude Code takes more keys beside the command (padding, refreshInterval …); they stay.
    return statusLineCommand.trim() ? { statusLine: { ...base.statusLine?.statusLine, type: "command", command: statusLineCommand.trim() } } : {};
  }

  const isDirty = (part: Part): boolean => initial[part] !== undefined && !sameSettings(initial[part], build(part));
  const merged = (part: Part, latest: ClaudeConfigSettings) => mergeFormSettings(base[part] ?? {}, latest, initial[part] ?? {}, $state.snapshot(build(part)));
  const isConflict = (part: Part): boolean => {
    if (!isDirty(part)) return false;
    try { merged(part, stored); return false; } catch { return true; }
  };
  $effect(() => {
    const data = query.data;
    if (data) untrack(() => { for (const part of PARTS) if (!isDirty(part)) load(part, data.settings ?? {}); });
  });

  const save = createMutation(() => ({
    mutationFn: async (part: Part) => {
      const latest = await claudeSettingsApi.get();
      // A stored document that fails another check comes back raw and may still carry the retired
      // `advisorModel`, which the server refuses; it is never sent back.
      const { advisorModel: _retired, ...settings } = merged(part, latest.settings ?? {});
      return claudeSettingsApi.store({ settings, sha256: latest.sha256 ?? null, expected_revision: latest.revision });
    },
    onSuccess: (result, part) => {
      load(part, result.settings ?? {});
      qc.setQueryData(claudeSettingsKeys.config(), result);
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: claudeSettingsKeys.config() });
    },
    onError: () => { void query.refetch(); },
  }));

  const modeName = $derived(CLAUDE_PERMISSION_MODES.find((mode) => mode.value === (stored.permissionMode || DEFAULT_CLAUDE_PERMISSION_MODE))?.label ?? stored.permissionMode);
  const ruleCount = $derived((["allow", "ask", "deny"] as const).map((kind) => [stored.permissions?.[kind]?.length ?? 0, kind] as const).filter(([n]) => n).map(([n, kind]) => `${n} ${kind}`).join(", ") || "None");
  const variables = $derived(Object.keys(stored.env ?? {}).length);
  const events = $derived(Object.keys(stored.hooks ?? {}).length);
  const statusLine = $derived(typeof stored.statusLine?.command === "string" ? stored.statusLine.command : "");
  /** The document as it will be stored, open drafts included. */
  const preview = $derived(PARTS.reduce<ClaudeConfigSettings>((doc, part) => mergeFormSettings(doc, doc, initial[part] ?? {}, build(part)), stored));
</script>

{#snippet row(part: Part, id: string, label: string, value: string | undefined, fields: Snippet, info?: Snippet, readOnly = false)}
  <SettingsRow {id} {label} {value} {info} dirty={isDirty(part)}>
    {#if !canManage}<ReadOnly needs="content.manage" />{/if}
    {#if readOnly}{@render fields()}{:else}
      <EditorForm {label} onSave={() => save.mutate(part)} onReset={() => { load(part, stored); save.reset(); }} dirty={isDirty(part)} conflict={isConflict(part)} disabled={!canManage || query.isError}
        pending={save.isPending && save.variables === part} saved={save.isSuccess && save.variables === part} error={save.isError && save.variables === part && !isConflict(part) ? save.error : null}>
        <fieldset class="min-w-0" disabled={!canManage || save.isPending}><legend class="sr-only">{label}</legend><div class="space-y-4">{@render fields()}</div></fieldset>
      </EditorForm>
    {/if}
  </SettingsRow>
{/snippet}

{#snippet modeInfo()}
  <p>A host's security level wins over this mode.</p>
  <p>A host that runs as root never gets Bypass permissions; it starts in Auto.</p>
{/snippet}
{#snippet modeFields()}
  <FormField id="claude-permission-mode-select" label="New sessions start in" hint={MODE_MEANING[permissionMode]}>
    {#snippet children(field)}<SimpleSelect id="claude-permission-mode-select" class="w-64" value={permissionMode} options={CLAUDE_PERMISSION_MODES} disabled={!canManage || save.isPending} onValueChange={(value) => { permissionMode = value; }} aria-describedby={field.describedBy} />{/snippet}
  </FormField>
  {#if permissionMode === "bypassPermissions"}<p class="text-body-sm text-warning">Claude can then change or delete anything its user can.</p>{/if}
{/snippet}

{#snippet ruleInfo()}<p>Allowed calls run at once, asked calls wait for a confirmation and denied calls are never made.</p>{/snippet}
{#snippet ruleFields()}
  <RepeatableList bind:items={allow} heading="Allow" label="Allow rule" placeholder="Bash(npm run *)" addLabel="Add allow rule" />
  <RepeatableList bind:items={ask} heading="Ask" label="Ask rule" placeholder="Bash(git push *)" addLabel="Add ask rule" />
  <RepeatableList bind:items={deny} heading="Deny" label="Deny rule" placeholder="Read(./secrets/**)" addLabel="Add deny rule" />
{/snippet}

{#snippet envFields()}<KeyValueList bind:rows={env} mono keyLabel="Name" keyPlaceholder="NAME" valuePlaceholder="value" addLabel="Add variable" />{/snippet}

{#snippet hookInfo()}<p>Commands Claude Code runs at certain moments, for example before it uses a tool.</p>{/snippet}
{#snippet hookFields()}
  {#if hasAdvancedHooks(stored.hooks)}
    <p class="text-body-sm text-muted-foreground">These hooks contain additional types or options. Change them through the configuration API; every save here keeps them.</p>
    <MdPreview json={stored.hooks} />
  {:else}<HooksEditor bind:hooks disabled={!canManage || save.isPending} />{/if}
{/snippet}

{#snippet statusFields()}
  <FormField id="claude-status-line-command" label="Command">
    <Input id="claude-status-line-command" class="font-mono" bind:value={statusLineCommand} placeholder="~/.claude/statusline.sh" autocomplete="off" spellcheck={false} />
  </FormField>
{/snippet}

{#snippet expertRows()}
  {@render row("env", "claude-env", "Environment variables", variables ? `${variables} set` : "None", envFields)}
  {@render row("hooks", "claude-hooks", "Hooks", events ? `On ${events} ${events === 1 ? "event" : "events"}` : "None", hookFields, hookInfo, hasAdvancedHooks(stored.hooks))}
  {@render row("statusLine", "claude-status-line", "Status line", statusLine.length > 40 ? `${statusLine.slice(0, 39)}…` : statusLine || "None", statusFields)}
  <SettingsRow id="claude-settings-json" label="settings.json preview" value={query.data?.revision ? `Revision ${query.data.revision}` : "Not saved yet"}>
    <MdPreview json={preview} />
    {#if query.data?.sha256}<p class="break-all font-mono text-caption text-muted-foreground">SHA-256 {query.data.sha256}</p>{/if}
  </SettingsRow>
{/snippet}

<DraftGuard dirty={PARTS.some(isDirty)} preserveOnSamePath />
<SettingsGroup id="claude-advanced" title="Claude options">
  <div id="claude-client" class="scroll-mt-20 divide-y">
    {#if !$authStore.can("content.read")}
      <StateBlock state="denied" message="No access to the Claude client settings" capability="content.read" />
    {:else if !query.data}
      <div class="px-4 py-1">
        {#if query.isError}<StateBlock state="error" cause={query.error} message={`Could not load Claude settings: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry Claude settings" />
        {:else}<StateBlock state="loading" rows={2} message="Loading Claude settings" />{/if}
      </div>
    {:else}
      {#if query.isError}<div class="px-4 py-3"><StateBlock state="stale" cause={query.error} message={`Could not refresh Claude settings: ${query.error.message}`} onRetry={() => void query.refetch()} retryLabel="Retry Claude settings" /></div>{/if}
      {@render row("permissionMode", "claude-permission-mode", "Permission mode", modeName, modeFields, modeInfo)}
      {@render row("permissions", "claude-permissions", "Permission rules", ruleCount, ruleFields, ruleInfo)}
    {/if}
    {@render children?.()}
  </div>
</SettingsGroup>
{@render expert(query.data ? expertRows : undefined, EXPERT_PARTS.some(isDirty))}
