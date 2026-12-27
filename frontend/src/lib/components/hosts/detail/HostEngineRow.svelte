<script lang="ts">
  /**
   * One engine on this host: on or off in the row, its version beside the name, and behind the name what
   * this host does differently from the fleet (version, model, effort). An empty choice follows the fleet.
   */
  import { untrack } from "svelte";
  import { useQueryClient } from "@tanstack/svelte-query";
  import { DraftGuard, EditorForm, SettingsRow, type RowReport } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { filterModelOptions } from "#lib/components/ui/model-select/policy.ts";
  import { createClaudeVersionMutation, createCodexVersionMutation, createGrokVersionMutation, createKimiVersionMutation, createModelOverrideMutation } from "#lib/api/hosts.ts";
  import { modelPolicyQuery } from "#lib/api/model-policy.ts";
  import { modelDefaultsQuery } from "#lib/api/settings.ts";
  import type { HostDetail, HostDetailResponse } from "#lib/api/types.ts";
  import { ENGINE_META, type Engine } from "#lib/constants/engines.ts";
  import { CLAUDE_MODEL_OPTIONS, CODEX_MODELS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS, MODEL_EFFORTS, MODEL_MIN_CLI_VERSIONS, REASONING_EFFORT_OPTIONS } from "#lib/constants/models.ts";
  import { withCliFloor } from "#lib/utils/cli-version.ts";
  import { engineRowNote } from "../hostEngineInfo";
  import { overtaken, ownOverrides, sameValues, type OwnValues } from "./hostOverrides";

  type Props = {
    host: HostDetail; id: string; engine: Engine; overview?: HostDetailResponse["overview"];
    assigned: boolean; locked: boolean; canManage: boolean; /** How switching it on or off went. */ report?: Partial<RowReport>; onToggle: (value: boolean) => void;
  };
  let { host, id, engine, overview, assigned, locked, canManage, report, onToggle }: Props = $props();

  const uid = $props.id();
  const qc = useQueryClient();
  // A row belongs to one engine for its whole life (the list is keyed by it).
  const which = untrack(() => engine);
  const versionMutation = { codex: createCodexVersionMutation, claude: createClaudeVersionMutation, grok: createGrokVersionMutation, kimi: createKimiVersionMutation }[which](qc);
  const modelMutation = createModelOverrideMutation(qc);
  const defaults = modelDefaultsQuery(which);
  const policy = modelPolicyQuery(which);
  const label = ENGINE_META[which].label;

  const stored = $derived(ownOverrides(host, engine));
  let version = $state("");
  let model = $state("");
  let effort = $state("");
  /** The stored values this draft started from. */
  let base = $state.raw<OwnValues | null>(null);
  const draft = $derived({ version: version.trim(), model, effort });
  const dirty = $derived(base !== null && !sameValues(draft, base) && !sameValues(draft, stored));
  const conflict = $derived(base !== null && dirty && overtaken(draft, base, stored));
  function adopt(v = stored): void { version = v.version; model = v.model; effort = v.effort; base = v; }
  $effect(() => { const next = stored; untrack(() => { if (!dirty) adopt(next); }); });

  const fleetVersion = $derived({ codex: overview?.versions?.client_version, claude: overview?.versions?.claude_version, grok: overview?.versions?.grok_version, kimi: overview?.versions?.kimi_version }[which]);
  const installed = $derived({ codex: host.client_version, claude: host.claude_client_version, grok: null, kimi: null }[which]);
  const all = { codex: CODEX_MODELS, claude: CLAUDE_MODEL_OPTIONS, grok: GROK_MODEL_OPTIONS, kimi: KIMI_MODEL_OPTIONS }[which];
  const nameOf = (value: string) => all.find((option) => option.value === value)?.label ?? value;
  const effortName = (value: string) => REASONING_EFFORT_OPTIONS.find((option) => option.value === value)?.label ?? value;

  // A model the host's CLI cannot run yet stays in the list, disabled, with the version it needs; a
  // "latest only" policy drops the replaced ones.
  const floored = $derived(withCliFloor(all, installed, (value) =>
    which === "codex" || which === "claude" ? defaults.data?.catalog?.find((entry) => entry.model === value)?.min_cli_version ?? (which === "codex" ? MODEL_MIN_CLI_VERSIONS.codex[value] : undefined) : undefined));
  const offered = $derived(filterModelOptions(floored, policy.data, stored.model));
  const models = $derived([
    { value: "", label: defaults.data?.model ? `Fleet default (${nameOf(defaults.data.model)})` : "Fleet default" },
    ...offered.map((option) => ({ value: option.value, label: option.disabled ? `${option.label}, needs ${option.minimum}` : option.label, disabled: option.disabled })),
  ]);
  const successor = $derived(policy.data?.latest_only && stored.model ? policy.data.replacements[stored.model] : undefined);
  const effective = $derived(model || defaults.data?.model || "");
  const efforts = $derived.by(() => {
    // Claude's effort has no editor here; a pin stored earlier can only be handed back to the fleet.
    const values = which === "claude" ? (stored.effort ? [stored.effort] : [])
      : which === "codex" ? REASONING_EFFORT_OPTIONS.map((option) => option.value)
      : defaults.data?.catalog?.find((entry) => entry.model === effective)?.persistent_efforts ?? MODEL_EFFORTS[which][effective] ?? ["low", "medium", "high"];
    const known = effort && !values.includes(effort) ? [...values, effort] : values;
    return known.length ? [{ value: "", label: "Fleet default" }, ...known.map((value) => ({ value, label: effortName(value) }))] : [];
  });
  const own = $derived([stored.model ? nameOf(stored.model) : null, stored.effort ? `effort ${effortName(stored.effort).toLowerCase()}` : null].filter(Boolean).join(", "));
  const description = $derived([engineRowNote(host, engine), assigned && own ? `Only here: ${own}` : null].filter(Boolean).join(" · "));

  let pending = $state(false);
  let saved = $state(false);
  let error = $state<unknown>(null);
  async function save(): Promise<void> {
    const next = draft, before = stored;
    pending = true; saved = false; error = null;
    try {
      if (next.version !== before.version) await versionMutation.mutateAsync({ id, version: next.version || null });
      if (next.model !== before.model || next.effort !== before.effort) {
        await modelMutation.mutateAsync({ id, engine: which, ...(next.model !== before.model ? { model: next.model || null } : {}), ...(next.effort !== before.effort ? { reasoning_effort: next.effort || null } : {}) });
      }
      // The stored values follow with the refetch; until then the draft that was saved is the baseline.
      version = next.version; base = next; saved = true;
    } catch (err) { error = err; }
    finally { pending = false; }
  }
</script>

<DraftGuard {dirty} />
<SettingsRow id="engine-{engine}" testId="host-engine-{engine}" {engine} {label} {description} expandable {dirty} {...report}>
  {#snippet control()}<Switch bind:checked={() => assigned, () => {}} disabled={locked} aria-label="{label} engine" onCheckedChange={(value) => onToggle(value)} />{/snippet}
  {#if assigned}
    <EditorForm label="{label} on this host" saveLabel="Save" onSave={() => void save()} onReset={() => { adopt(); error = null; }} {dirty} {conflict} disabled={!canManage} {pending} {saved} {error}>
      <div class="grid gap-x-4 gap-y-4 sm:grid-cols-3">
        <FormField id="{uid}-version" label="Version">
          <Input id="{uid}-version" class="font-mono" bind:value={version} placeholder={fleetVersion ? `Fleet default (${fleetVersion})` : "Fleet default"} disabled={!canManage || pending} autocomplete="off" spellcheck={false} oninput={() => (saved = false)} />
        </FormField>
        <FormField id="{uid}-model" label="Model" hint={successor && successor !== stored.model ? `Replaced by ${nameOf(successor)}` : offered.some((option) => option.disabled) ? `For more models run ${ENGINE_META[which].command} update on the host.` : undefined}>
          {#snippet children({ describedBy })}<SimpleSelect id="{uid}-model" class="w-full" value={model} options={models} disabled={!canManage || pending} aria-describedby={describedBy} onValueChange={(value) => { model = value; saved = false; }} />{/snippet}
        </FormField>
        {#if efforts.length}
          <FormField id="{uid}-effort" label="Effort">
            <SimpleSelect id="{uid}-effort" class="w-full" value={effort} options={efforts} disabled={!canManage || pending} onValueChange={(value) => { effort = value; saved = false; }} />
          </FormField>
        {/if}
      </div>
    </EditorForm>
  {:else}
    <p class="text-body-sm text-muted-foreground">Turn {label} on to choose a version or model for this host.</p>
  {/if}
</SettingsRow>
