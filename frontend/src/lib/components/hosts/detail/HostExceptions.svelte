<script lang="ts">
  import type { Engine } from "../../../constants/engines";
  /** Advanced: per-host exceptions (model / version / agents document overrides). Blank inherits the fleet default. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { Button } from "#lib/components/ui/button/index.ts";
  import {
    createAgentsVersionMutation,
    createClaudeVersionMutation,
    createCodexVersionMutation,
    createGrokVersionMutation,
    createKimiVersionMutation,
    createModelOverrideMutation,
    hostEngines,
  } from "#lib/api/hosts.ts";
  import { modelDefaultsQuery } from "#lib/api/settings.ts";
  import { modelPolicyQuery } from "#lib/api/model-policy.ts";
  import { filterModelOptions } from "#lib/components/ui/model-select/policy.ts";
  import { blockedModelsNote, withCliFloor } from "#lib/utils/cli-version.ts";
  import { CLAUDE_MODEL_OPTIONS, CODEX_MODELS, DEFAULT_MODELS, GROK_MODEL_OPTIONS, KIMI_MODEL_OPTIONS, MODEL_EFFORTS, MODEL_MIN_CLI_VERSIONS, REASONING_EFFORT_OPTIONS } from "#lib/constants/models.ts";
  import type { HostDetailResponse, HostEngine } from "#lib/api/types.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import EnginePanel from "../EnginePanel.svelte";
  import InputDialog from "../InputDialog.svelte";
  import OverridePopover from "../OverridePopover.svelte";
  import { runQuiet } from "./actions";
  import { claudeEffortPin, keptOverrides, overrideKindLabel, type HostOverride } from "./hostOverrides";
  import ReadOnlyNote from "./ReadOnlyNote.svelte";
  import { useFleetEngines } from "#lib/engines/fleet-engines.ts";

  type Props = { host: HostDetailResponse["host"]; overview: HostDetailResponse["overview"] | undefined; id: string };
  let { host, overview, id }: Props = $props();

  const qc = useQueryClient();
  const codexVersion = createCodexVersionMutation(qc);
  const claudeVersion = createClaudeVersionMutation(qc);
  const grokVersion = createGrokVersionMutation(qc);
  const kimiVersion = createKimiVersionMutation(qc);
  const modelOverride = createModelOverrideMutation(qc);
  const agentsVersion = createAgentsVersionMutation(qc);
  const grokDefaults = modelDefaultsQuery("grok");
  const kimiDefaults = modelDefaultsQuery("kimi");
  const codexDefaults = modelDefaultsQuery("codex");

  const fleet = useFleetEngines();
  // Exceptions only for engines switched on fleet-wide; a switched-off one is not part of the fleet.
  const engines = $derived(hostEngines(host).filter((engine) => $fleet.isEnabled(engine)));
  const canManage = $derived($authStore.can("hosts.manage"));
  // Values stored for an engine that has no panel here (not on the host, or switched off fleet-wide) stay visible, each with its own Clear.
  const kept = $derived(keptOverrides(host, engines as HostEngine[]));
  const effortPin = $derived(claudeEffortPin(host));
  const versions = $derived(overview?.versions);
  function clearKept(o: HostOverride): Promise<void> {
    if (o.kind === "version") {
      const mutation = { codex: codexVersion, claude: claudeVersion, grok: grokVersion, kimi: kimiVersion }[o.engine];
      return runQuiet(mutation.mutateAsync({ id, version: null }));
    }
    return runQuiet(modelOverride.mutateAsync({ id, engine: o.engine, ...(o.kind === "model" ? { model: null } : { reasoning_effort: null }) }));
  }
  const grokModel = $derived(host.grok_model_override ?? grokDefaults.data?.model ?? DEFAULT_MODELS.grok);
  const kimiModel = $derived(host.kimi_model_override ?? kimiDefaults.data?.model ?? DEFAULT_MODELS.kimi);
  const grokEfforts = $derived(
    (grokDefaults.data?.catalog.find((model) => model.model === grokModel)?.persistent_efforts
      ?? MODEL_EFFORTS.grok[grokModel] ?? ["low", "medium", "high", "xhigh"])
      .map((value) => ({ value, label: REASONING_EFFORT_OPTIONS.find((option) => option.value === value)?.label ?? value })),
  );
  const kimiEfforts = $derived(
    (kimiDefaults.data?.catalog.find((model) => model.model === kimiModel)?.persistent_efforts
      ?? MODEL_EFFORTS.kimi[kimiModel] ?? ["low", "high", "max"])
      .map((value) => ({ value, label: REASONING_EFFORT_OPTIONS.find((option) => option.value === value)?.label ?? value })),
  );
  const codexModels = $derived(withCliFloor(CODEX_MODELS, host.client_version, (model) =>
    codexDefaults.data?.catalog?.find((entry) => entry.model === model)?.min_cli_version ?? MODEL_MIN_CLI_VERSIONS.codex[model]));
  // Claude's documented per-model floors arrive in the catalog; the observed
  // version is the host's reported Claude CLI, never Codex's or a desired pin.
  const claudeDefaults = modelDefaultsQuery("claude");
  const claudeModels = $derived(withCliFloor(CLAUDE_MODEL_OPTIONS, host.claude_client_version, (model) =>
    claudeDefaults.data?.catalog?.find((entry) => entry.model === model)?.min_cli_version));
  // Only models the picker offers: a "latest only" policy hides the replaced ones.
  const codexPolicy = modelPolicyQuery("codex");
  const claudePolicy = modelPolicyQuery("claude");
  const codexBlocked = $derived(blockedModelsNote(filterModelOptions(codexModels, codexPolicy.data), "Codex CLI"));
  const claudeBlocked = $derived(blockedModelsNote(filterModelOptions(claudeModels, claudePolicy.data), "Claude Code"));
  let agentsOpen = $state(false);

  const model = (engine: Engine) => (value: string | null) => runQuiet(modelOverride.mutateAsync({ id, engine, model: value }));
  const effort = (engine: "codex" | "grok" | "kimi") => (value: string | null) => runQuiet(modelOverride.mutateAsync({ id, engine, reasoning_effort: value }));
</script>

<div>
  <h3 class="text-h2">Per-host exceptions</h3>
  <p class="mb-2 text-body-sm text-muted-foreground">Host overrides. Clearing one makes the host follow the fleet default again.</p>
  {#if !canManage}<ReadOnlyNote capability="hosts.manage" />{/if}
  <div class="grid gap-x-8 gap-y-4 grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))]">
    {#if engines.includes("codex")}
      <EnginePanel engine="codex">
        <OverridePopover label="Version" override={host.client_version_override} inheritedValue={versions?.client_version} inheritedLabel="fleet target" placeholder={versions?.client_version ?? "0.30.0"} disabled={!canManage} pending={codexVersion.isPending} onSave={(v) => runQuiet(codexVersion.mutateAsync({ id, version: v }))} />
        <OverridePopover label="Model" override={host.model_override} options={codexModels} disabled={!canManage} pending={modelOverride.isPending} onSave={model("codex")} />
        {#if codexBlocked}
          <p class="text-body-sm text-muted-foreground">{codexBlocked} Run cdx update on this host, or cron run to report an installed version.</p>
        {/if}
        <OverridePopover label="Reasoning effort" override={host.reasoning_effort_override} options={REASONING_EFFORT_OPTIONS} disabled={!canManage} pending={modelOverride.isPending} onSave={effort("codex")} />
      </EnginePanel>
    {/if}
    {#if engines.includes("claude")}
      <EnginePanel engine="claude">
        <OverridePopover label="Version" override={host.claude_client_version_override} inheritedValue={versions?.claude_version} inheritedLabel="fleet target" placeholder={versions?.claude_version ?? "1.0.0"} disabled={!canManage} pending={claudeVersion.isPending} onSave={(v) => runQuiet(claudeVersion.mutateAsync({ id, version: v }))} />
        <OverridePopover label="Model" override={host.claude_model_override} options={claudeModels} disabled={!canManage} pending={modelOverride.isPending} onSave={model("claude")} />
        {#if claudeBlocked}
          <p class="text-body-sm text-muted-foreground">{claudeBlocked} Run clx update on this host, or cron run to report an installed version.</p>
        {/if}
        {#if effortPin}
          <div class="flex items-center justify-between gap-3 border-b py-2.5 last:border-b-0">
            <div class="min-w-0">
              <div class="text-body">Reasoning effort</div>
              <div class="truncate font-mono text-caption text-muted-foreground">{effortPin} <span class="font-sans">· set for this host</span></div>
            </div>
            <Button variant="outline" size="sm" disabled={!canManage || modelOverride.isPending} onclick={() => void runQuiet(modelOverride.mutateAsync({ id, engine: "claude", reasoning_effort: null }))}>Clear override</Button>
          </div>
        {/if}
      </EnginePanel>
    {/if}
    {#if engines.includes("grok")}
      <EnginePanel engine="grok">
        <OverridePopover label="Version" override={host.grok_client_version_override ?? null} inheritedValue={versions?.grok_version} inheritedLabel="fleet target" placeholder={versions?.grok_version ?? "1.0.50"} disabled={!canManage} pending={grokVersion.isPending} onSave={(v) => runQuiet(grokVersion.mutateAsync({ id, version: v }))} />
        <OverridePopover label="Model" override={host.grok_model_override ?? null} options={GROK_MODEL_OPTIONS} disabled={!canManage} pending={modelOverride.isPending} onSave={model("grok")} />
        <OverridePopover label="Reasoning effort" override={host.grok_reasoning_effort_override ?? null} options={grokEfforts} disabled={!canManage} pending={modelOverride.isPending} onSave={effort("grok")} />
      </EnginePanel>
    {/if}
    {#if engines.includes("kimi")}
      <EnginePanel engine="kimi">
        <OverridePopover label="Version" override={host.kimi_client_version_override ?? null} inheritedValue={versions?.kimi_version} inheritedLabel="fleet target" placeholder={versions?.kimi_version ?? "2.5.3"} disabled={!canManage} pending={kimiVersion.isPending} onSave={(v) => runQuiet(kimiVersion.mutateAsync({ id, version: v }))} />
        <OverridePopover label="Model" override={host.kimi_model_override ?? null} options={KIMI_MODEL_OPTIONS} disabled={!canManage} pending={modelOverride.isPending} onSave={model("kimi")} />
        <OverridePopover label="Reasoning effort" override={host.kimi_reasoning_effort_override ?? null} options={kimiEfforts} disabled={!canManage} pending={modelOverride.isPending} onSave={effort("kimi")} />
      </EnginePanel>
    {/if}
  </div>
  {#each kept as o (`${o.engine}-${o.kind}`)}
    <div class="mt-2 flex items-center justify-between gap-3 border-b py-2.5" data-testid="kept-override">
      <div class="min-w-0 text-body">{engineLabel(o.engine)}: {overrideKindLabel(o.kind)} override kept <span class="text-muted-foreground">({o.value}; engine not active on this host)</span></div>
      <Button variant="outline" size="sm" disabled={!canManage || modelOverride.isPending} onclick={() => void clearKept(o)}>Clear</Button>
    </div>
  {/each}
  <div class="mt-2 flex items-center justify-between gap-3 border-b py-2.5">
    <div class="min-w-0">
      <div class="text-body">Agent rules document</div>
      <div class="truncate font-mono text-caption text-muted-foreground">{host.agents_document_id_override ?? "Follows the fleet default"}</div>
    </div>
    <Button variant="outline" size="sm" disabled={!canManage} onclick={() => (agentsOpen = true)}>Edit</Button>
  </div>
</div>

<InputDialog
  bind:open={agentsOpen}
  onOpenChange={(v) => (agentsOpen = v)}
  title="Agent rules document"
  description="Pin a specific agent-rules (agents) document by id for this host. Empty follows the fleet default."
  label="Agents document id"
  placeholder="42"
  confirmLabel="Save document pin"
  initialValue={host.agents_document_id_override ? String(host.agents_document_id_override) : ""}
  onSubmit={(v) => {
    const parsed = v === null || v === "" ? null : Number.parseInt(v, 10);
    return runQuiet(agentsVersion.mutateAsync({ id, document_id: Number.isFinite(parsed) ? parsed : null }));
  }}
/>
