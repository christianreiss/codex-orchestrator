/**
 * The Agent rules draft: the stored document, the module selection and custom
 * instructions, the composed Markdown, and the three things that change them
 * (compose, save, generation mode). Construct during component initialisation.
 */
import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { toast } from "svelte-sonner";
import { agentsApi } from "#lib/api/agents.ts";
import { ApiError } from "#lib/api/client.ts";
import type {
  AgentPolicyComposition,
  AgentPolicyModuleId,
  AgentPolicyProvenanceEntry,
  AgentsDocument,
  AgentsGenerationMode,
} from "#lib/api/types.ts";

export const GENERATION_MODES: Array<{ id: AgentsGenerationMode; label: string; hint: string }> = [
  { id: "managed", label: "Generated", hint: "Modules and custom instructions are composed into the document." },
  { id: "manual", label: "Manual", hint: "You write the document; nothing is composed." },
  { id: "off", label: "Disabled", hint: "Modules are not served. Hosts still get the fleet policy, your custom instructions, and capability guidance." },
];

type Hydratable = {
  builder_state?: AgentPolicyComposition | null;
  content?: string;
  builder_catalog?: AgentsDocument["builder_catalog"];
};

export class RulesDocState {
  private qc = useQueryClient();
  private store = createQuery(() => ({ queryKey: ["agents"], queryFn: () => agentsApi.get() }));
  get query() {
    return this.store;
  }
  get data(): AgentsDocument | undefined {
    return this.store.data;
  }

  baseline = $state("");
  /**
   * The version a save created while the fleet was locked to an older one. Hosts
   * keep getting the locked version, so the page says so beside the save state
   * until the fleet is served the latest again.
   */
  savedWhileLockedId = $state<number | null>(null);
  private submitted = "";
  get saveError() { return this.saveStore.error ?? this.composeStore.error ?? this.modeStore.error; }
  get saved() { return this.saveStore.isSuccess; }
  content = $state("");
  serverSha = $state<string | null>(null);
  hydrated = $state(false);
  /**
   * The fleet master switch, and the single authority for which editor is
   * open. `builder_state` says how a version was authored (it hydrates the
   * editor); it does not say what mode the fleet is in.
   */
  generationMode = $state<AgentsGenerationMode>("managed");
  builderMode = $derived(this.generationMode !== "manual");
  /** False when the served version predates the builder, so the draft is unsaved. */
  documentIsBuilt = $state(true);
  enabledModules = $state<AgentPolicyModuleId[]>([]);
  customInstructions = $state("");
  composedDraft = $state("");
  composedProvenance = $state<AgentPolicyProvenanceEntry[]>([]);

  draftComposition = $derived<AgentPolicyComposition>({
    schema_version: 1,
    template_id: "fleet-standard",
    template_version: 1,
    enabled_modules: this.enabledModules,
    custom_instructions: this.customInstructions,
  });
  draftKey = $derived(JSON.stringify(this.builderMode ? this.draftComposition : this.content));
  dirty = $derived(this.hydrated && this.draftKey !== this.baseline);
  /** What the "canonical base" pane shows: in manual mode, the textarea itself. */
  canonicalDraft = $derived(this.builderMode ? this.composedDraft : this.content);
  generationModeHint = $derived(GENERATION_MODES.find((entry) => entry.id === this.generationMode)?.hint ?? "");

  private composeStore = createMutation(() => ({
      mutationFn: (composition: AgentPolicyComposition) => agentsApi.compose(composition),
      onSuccess: (result) => {
        this.composedDraft = result.content;
        this.composedProvenance = result.provenance ?? [];
      },
      onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to compose policy"),
    }));
  get composing() {
    return this.composeStore.isPending;
  }

  // `sha256` is a submit-time integrity check against the NEW content being
  // sent, not an optimistic-concurrency token. Never pass the previous hash.
  private saveStore = createMutation(() => ({
      mutationFn: () => {
        this.submitted = this.draftKey;
        return this.builderMode ? agentsApi.store({ composition: this.draftComposition }) : agentsApi.store({ content: this.content });
      },
      onSuccess: (result) => {
        this.baseline = this.submitted;
        this.serverSha = result.sha256 ?? null;
        if (this.builderMode) this.content = this.composedDraft;
        const servedId = this.data?.served_id ?? this.data?.active_id ?? null;
        if (result.status !== "unchanged" && this.data?.mode === "locked" && result.version_id != null && result.version_id !== servedId) {
          this.savedWhileLockedId = result.version_id;
          toast.warning(`Saved as #${result.version_id}. Hosts still get #${servedId ?? "?"} (locked).`);
        } else {
          toast.success(result.status === "unchanged" ? "No changes to save" : `Stored version #${result.version_id ?? "?"}`);
        }
        void this.qc.invalidateQueries({ queryKey: ["agents"] });
      },
      onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to save"),
    }));
  get saving() {
    return this.saveStore.isPending;
  }
  save() {
    this.saveStore.mutate();
  }

  // Applied fleet-wide the moment it is saved, with no new document version:
  // the mode changes what a stored document contributes when rendered, not what
  // is stored. Flipping back restores the modules exactly.
  private modeStore = createMutation(() => ({
      mutationFn: (mode: AgentsGenerationMode) => agentsApi.setGenerationMode(mode),
      onSuccess: (result) => {
        // Only after the server has it: the effective preview keys off this value.
        this.generationMode = result.mode;
        // Leaving the builder for a hand-written document starts from what the fleet is served today.
        if (result.mode === "manual") this.content = this.composedDraft || this.content;
        toast.success(
          result.mode === "off"
            ? "Generation disabled — hosts keep the fleet policy and capability guidance"
            : result.mode === "manual"
              ? "Switched to a hand-written document"
              : "Generating the fleet policy document",
        );
        void this.qc.invalidateQueries({ queryKey: ["agents"] });
      },
      onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to change generation mode"),
    }));
  get modePending() {
    return this.modeStore.isPending;
  }
  /** The mode awaiting the operator's confirmation, set only while the draft has unsaved edits. */
  modeConfirmTarget = $state<AgentsGenerationMode | null>(null);
  modeConfirmOpen = $state(false);
  setGenerationMode(mode: AgentsGenerationMode) {
    if (mode === this.generationMode) return;
    if (this.dirty) {
      this.modeConfirmTarget = mode;
      this.modeConfirmOpen = true;
      return;
    }
    this.modeStore.mutate(mode);
  }
  confirmGenerationMode() {
    const mode = this.modeConfirmTarget;
    this.modeConfirmOpen = false;
    this.modeConfirmTarget = null;
    if (mode) this.modeStore.mutate(mode);
  }

  constructor() {
    $effect(() => {
      const data = this.data;
      if (data && !this.hydrated) this.hydrateDocument(data);
    });

    // Never gate this on which preview is showing. `composedDraft` is what Save
    // writes back into `content`; a compose skipped to save a request is a save
    // that stores the wrong bytes. Composing is pure CPU on the server.
    $effect(() => {
      if (!this.hydrated || !this.builderMode) return;
      const composition = this.draftComposition;
      const timer = setTimeout(() => this.composeStore.mutate(composition), 150);
      return () => clearTimeout(timer);
    });
  }

  /**
   * A document that predates the policy builder has no module selection to
   * restore: seed an unsaved draft with every default module on and the
   * hand-written body carried into custom instructions. Nothing is stored
   * until Save.
   */
  hydrateBuilder(data: Hydratable): void {
    const builder = data.builder_state ?? null;
    this.documentIsBuilt = builder !== null;
    const catalog = data.builder_catalog ?? this.data?.builder_catalog;
    this.enabledModules = builder
      ? [...builder.enabled_modules]
      : (catalog?.modules ?? []).filter((module) => module.default_enabled).map((module) => module.id as AgentPolicyModuleId);
    this.customInstructions = builder?.custom_instructions ?? (data.content ?? "").trim();
    this.composedDraft = builder ? data.content ?? "" : "";
  }

  hydrateDocument(data: AgentsDocument): void {
    this.content = data.content ?? "";
    this.serverSha = data.sha256 ?? null;
    this.generationMode = data.generation_mode ?? "managed";
    this.hydrateBuilder(data);
    this.baseline = this.draftKey;
    this.hydrated = true;
  }

  setModule(id: string, enabled: boolean): void {
    const moduleId = id as AgentPolicyModuleId;
    this.enabledModules = enabled
      ? Array.from(new Set([...this.enabledModules, moduleId]))
      : this.enabledModules.filter((candidate) => candidate !== moduleId);
  }
}
