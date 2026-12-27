/**
 * The Agent rules draft: the stored document, the module selection and custom
 * instructions, the composed Markdown, and the three things that change them
 * (compose, save, generation mode). Construct during component initialisation.
 */
import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { agentsApi } from "#lib/api/agents.ts";
import type {
  AgentPolicyComposition,
  AgentPolicyModuleId,
  AgentPolicyProvenanceEntry,
  AgentsDocument,
  AgentsGenerationMode,
} from "#lib/api/types.ts";

export const GENERATION_MODES: Array<{ id: AgentsGenerationMode; label: string; hint: string }> = [
  { id: "managed", label: "Generated", hint: "Put together from the parts and your own instructions." },
  { id: "manual", label: "Manual", hint: "You write the text. The parts come back when you switch back." },
  { id: "off", label: "Disabled", hint: "Hosts get only the fleet policy and your own instructions." },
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

  private baseline = $state("");
  /** What the baseline stands for, to go back to. */
  private stored: { modules: AgentPolicyModuleId[]; custom: string; content: string; built: boolean } | null = null;
  /**
   * The version a save created while the fleet was locked to an older one. Hosts
   * keep getting the locked version, so the page says so until the fleet is
   * served the latest again.
   */
  savedWhileLockedId = $state<number | null>(null);
  /** What the last save stored, for the word beside Save. */
  savedLabel = $state("Saved");
  private submitted = { key: "", stored: this.stored };
  get error(): Error | null { return this.saveStore.error ?? this.composeStore.error ?? this.modeStore.error; }
  get saved(): boolean { return this.saveStore.isSuccess; }
  content = $state("");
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
  /** Order of the modules is the server's business: switching one off and on again is no change. */
  draftKey = $derived(JSON.stringify(this.builderMode ? [this.enabledModules.toSorted(), this.customInstructions] : this.content));
  dirty = $derived(this.hydrated && this.draftKey !== this.baseline);
  /** There is something to store: an edit, or parts taken over from a hand-written version. */
  unsaved = $derived(this.dirty || (this.hydrated && this.builderMode && !this.documentIsBuilt));
  /** What this editor stores: in manual mode the text itself. */
  canonicalDraft = $derived(this.builderMode ? this.composedDraft : this.content);

  private composeStore = createMutation(() => ({
    mutationFn: (composition: AgentPolicyComposition) => agentsApi.compose(composition),
    onSuccess: (result) => {
      this.composedDraft = result.content;
      this.composedProvenance = result.provenance ?? [];
    },
    onSettled: (_result, error) => {
      const waiting = this.saveWaits;
      this.saveWaits = false;
      if (waiting && !error) this.saveStore.mutate();
    },
  }));

  // `sha256` is a submit-time integrity check against the NEW content being
  // sent, not an optimistic-concurrency token. Never pass the previous hash.
  private saveStore = createMutation(() => ({
    mutationFn: () => {
      this.submitted = { key: this.draftKey, stored: this.snapshot() };
      return this.builderMode ? agentsApi.store({ composition: this.draftComposition }) : agentsApi.store({ content: this.content });
    },
    onSuccess: (result) => {
      this.baseline = this.submitted.key;
      this.stored = this.submitted.stored;
      if (this.builderMode) { this.content = this.composedDraft; this.documentIsBuilt = true; }
      const servedId = this.data?.served_id ?? this.data?.active_id ?? null;
      this.savedLabel = result.version_id == null || result.status === "unchanged" ? "Saved" : `Saved as #${result.version_id}`;
      if (result.status !== "unchanged" && this.data?.mode === "locked" && result.version_id != null && result.version_id !== servedId) this.savedWhileLockedId = result.version_id;
      void this.qc.invalidateQueries({ queryKey: ["agents"] });
    },
  }));
  /** Save was pressed while the last change was still being composed; it follows as soon as that is in. */
  private saveWaits = $state(false);
  get saving(): boolean {
    return this.saveStore.isPending || this.saveWaits;
  }
  save(): void {
    if (this.composeStore.isPending) this.saveWaits = true;
    else this.saveStore.mutate();
  }
  private snapshot = () => ({ modules: [...this.enabledModules], custom: this.customInstructions, content: this.content, built: this.builderMode });
  /** Back to what is stored: the last save, which a locked fleet is not served, or the loaded document. */
  reset(): void {
    const { stored } = this;
    if (stored?.built !== this.builderMode) {
      if (this.data) this.adopt(this.data);
    } else if (stored.built) {
      this.enabledModules = [...stored.modules];
      this.customInstructions = stored.custom;
    } else this.content = stored.content;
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
      void this.qc.invalidateQueries({ queryKey: ["agents"] });
    },
  }));
  get modePending(): boolean {
    return this.modeStore.isPending;
  }
  /** The mode awaiting the operator's confirmation, set only while the draft has unsaved edits. */
  modeConfirmTarget = $state<AgentsGenerationMode | null>(null);
  modeConfirmOpen = $state(false);
  setGenerationMode(mode: AgentsGenerationMode): void {
    if (mode === this.generationMode) return;
    if (this.dirty) {
      this.modeConfirmTarget = mode;
      this.modeConfirmOpen = true;
      return;
    }
    this.modeStore.mutate(mode);
  }
  confirmGenerationMode(): void {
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
  private hydrateBuilder(data: Hydratable): void {
    const builder = data.builder_state ?? null;
    this.documentIsBuilt = builder !== null;
    const catalog = data.builder_catalog ?? this.data?.builder_catalog;
    this.enabledModules = builder
      ? [...builder.enabled_modules]
      : (catalog?.modules ?? []).filter((module) => module.default_enabled).map((module) => module.id as AgentPolicyModuleId);
    this.customInstructions = builder?.custom_instructions ?? (data.content ?? "").trim();
    this.composedDraft = builder ? data.content ?? "" : "";
  }

  private hydrateDocument(data: AgentsDocument): void {
    this.generationMode = data.generation_mode ?? "managed";
    this.adopt(data);
  }

  /**
   * Take over a stored version as the clean draft. Restoring an old version
   * restores its prose, never a generation mode nobody asked for.
   */
  adopt(data: Hydratable): void {
    this.content = data.content ?? "";
    this.hydrateBuilder(data);
    this.baseline = this.draftKey;
    this.stored = this.snapshot();
    this.hydrated = true;
  }

  setModule(id: string, enabled: boolean): void {
    const moduleId = id as AgentPolicyModuleId;
    this.enabledModules = enabled
      ? [...new Set([...this.enabledModules, moduleId])]
      : this.enabledModules.filter((candidate) => candidate !== moduleId);
  }
}
