/**
 * The Agent rules draft: the stored document, the module selection and custom
 * instructions, the composed Markdown, and the three things that change them
 * (compose, save, generation mode). Construct during component initialisation.
 */
import { untrack } from "svelte";
import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
import { agentsApi } from "#lib/api/agents.ts";
import type {
  AgentPolicyComposition,
  AgentPolicyModuleId,
  AgentPolicyProvenanceEntry,
  AgentsDocument,
  AgentsGenerationMode,
} from "#lib/api/types.ts";
import { isStaleSave, sameValue } from "../arrival";
import { DocumentDraft } from "../document-draft.svelte";
import { closedDraft, NO_RULES, ownRules, rulesKey, storedRules, type Rules } from "./stored-rules";

export const GENERATION_MODES: Array<{ id: AgentsGenerationMode; label: string; hint: string }> = [
  { id: "managed", label: "Generated", hint: "Put together from the parts and your own instructions." },
  { id: "manual", label: "Manual", hint: "You write the text. The parts come back when you switch back." },
  { id: "off", label: "Off", hint: "Hosts get only the fleet policy and your own instructions." },
];

export class RulesDocState {
  private qc = useQueryClient();
  private store = createQuery(() => ({ queryKey: ["agents"], queryFn: () => agentsApi.get() }));
  get query() {
    return this.store;
  }
  get data(): AgentsDocument | undefined {
    return this.store.data;
  }

  /**
   * The fleet master switch, and the single authority for which editor is
   * open. `builder_state` says how a version was authored (it hydrates the
   * editor); it does not say what mode the fleet is in.
   */
  generationMode = $state<AgentsGenerationMode>("managed");
  builderMode = $derived(this.generationMode !== "manual");
  /** What a mode changes: the parts, or the text by hand. */
  private open = (rules: Rules): unknown => rulesKey(rules, !this.builderMode);
  /** The draft of both editors and what it started from. Unsaved words in the closed one count as well. */
  readonly text: DocumentDraft<Rules, AgentsDocument> = new DocumentDraft(
    NO_RULES,
    () => this.data,
    (data: AgentsDocument) => {
      this.followMode(data.generation_mode ?? "managed");
      return storedRules(data);
    },
    () => this.saving || this.store.isFetching,
    (rules) => [this.open(rules), rules === this.text.draft ? this.closed : null],
    (draft, stored) => ownRules(draft, stored, !this.builderMode),
  );
  hydrated = $derived(this.text.base !== null);
  /** The editor that is open has unsaved words. */
  dirty = $derived(!!this.text.base && !sameValue(this.open(this.text.draft), this.open(this.text.base.value)));
  private get closed(): Partial<Rules> | null {
    return this.text.base && closedDraft($state.snapshot(this.text.draft) as Rules, this.text.base.value, !this.builderMode);
  }
  /** The text Manual was opened with. The parts had made it, so as long as it stands it is nobody's draft. */
  private begun: string | null = null;
  /** False when the stored version was written by hand, so the parts are still to be stored. */
  documentIsBuilt = $derived(this.text.base?.value.built ?? true);
  /** There is something to store: an edit, or parts taken over from a hand-written version. */
  unsaved = $derived(this.dirty || (this.hydrated && this.builderMode && !this.documentIsBuilt));

  /**
   * The version a save created while the fleet was locked to an older one. Hosts
   * keep getting the locked version, so the page says so until the fleet is
   * served the latest again.
   */
  savedWhileLockedId = $state<number | null>(null);
  /** What the last save stored, for the word beside Save. */
  savedLabel = $state("Saved");
  get error(): Error | null { return this.saveStore.error ?? this.composeStore.error ?? this.modeStore.error; }
  get saved(): boolean { return this.saveStore.isSuccess; }

  get content(): string { return this.text.draft.content; }
  set content(next: string) { this.text.draft.content = next; }
  get customInstructions(): string { return this.text.draft.custom; }
  set customInstructions(next: string) { this.text.draft.custom = next; }
  get enabledModules(): AgentPolicyModuleId[] { return this.text.draft.modules; }
  setModule(id: string, enabled: boolean): void {
    const moduleId = id as AgentPolicyModuleId;
    const others = this.enabledModules.filter((candidate) => candidate !== moduleId);
    this.text.draft.modules = enabled ? [...others, moduleId] : others;
  }
  composedProvenance = $state<AgentPolicyProvenanceEntry[]>([]);
  draftComposition = $derived<AgentPolicyComposition>({
    schema_version: 1,
    template_id: "fleet-standard",
    template_version: 1,
    enabled_modules: this.enabledModules,
    custom_instructions: this.customInstructions,
  });
  /** What this editor stores: in manual mode the text itself. */
  canonicalDraft = $derived(this.builderMode ? this.text.draft.composed : this.content);

  private composeStore = createMutation(() => ({
    mutationFn: (composition: AgentPolicyComposition) => agentsApi.compose(composition),
    onSuccess: (result) => {
      this.text.draft.composed = result.content;
      this.composedProvenance = result.provenance ?? [];
    },
    onSettled: (_result, error) => {
      const waiting = this.saveWaits;
      this.saveWaits = false;
      if (waiting && !error) this.saveStore.mutate();
    },
  }));

  // `sha256` is a submit-time integrity check against the NEW content being
  // sent, not an optimistic-concurrency token; `expected_revision` is that.
  private saveStore = createMutation(() => ({
    mutationFn: async () => {
      const sent = $state.snapshot(this.text.draft) as Rules;
      const { value: before, revision: expected_revision } = this.text.base!;
      if (this.builderMode) {
        const result = await agentsApi.store({ composition: this.draftComposition, expected_revision });
        return { ...result, stored: { ...sent, content: sent.composed, built: true } };
      }
      const result = await agentsApi.store({ content: sent.content, expected_revision });
      return { ...result, stored: { ...before, content: sent.content, built: false } };
    },
    meta: { inlineError: true },
    onSuccess: ({ status, version_id, stored }) => {
      const { closed } = this;
      this.text.saved(stored, version_id == null ? undefined : String(version_id));
      if (stored.built) Object.assign(this.text.draft, { content: stored.content }, closed);
      const servedId = this.data?.served_id ?? this.data?.active_id ?? null;
      this.savedLabel = version_id == null || status === "unchanged" ? "Saved" : `Saved as #${version_id}`;
      if (status !== "unchanged" && this.data?.mode === "locked" && version_id != null && version_id !== servedId) this.savedWhileLockedId = version_id;
      void this.qc.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: async (error) => { if (isStaleSave(error)) await this.store.refetch(); },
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
  /** Back to what is stored, in the editor that is open. */
  reset(): void {
    const { closed } = this;
    this.text.undo();
    Object.assign(this.text.draft, closed);
  }
  /**
   * Take over a stored version as the clean draft. Restoring an old version
   * restores its prose, never a generation mode nobody asked for.
   */
  adopt(data: AgentsDocument): void {
    this.text.load(storedRules(data));
  }

  // Applied fleet-wide the moment it is saved, with no new document version:
  // the mode changes what a stored document contributes when rendered, not what
  // is stored. Flipping back restores the modules exactly.
  private modeStore = createMutation(() => ({
    mutationFn: (mode: AgentsGenerationMode) => agentsApi.setGenerationMode(mode),
    onSuccess: (result) => {
      // Manual starts from what the parts make today, unless words written by hand are waiting there.
      const stored = this.text.base?.value.content ?? "";
      if (result.mode !== "manual") { if (this.content === this.begun) this.content = stored; }
      else if (this.builderMode && this.documentIsBuilt && this.content === stored) this.content = this.begun = this.text.draft.composed || stored;
      // Only after the server has it: the effective preview keys off this value.
      this.generationMode = result.mode;
      void this.qc.invalidateQueries({ queryKey: ["agents"] });
    },
  }));
  /** It may be switched elsewhere too. The other editor opens only over a clean draft. */
  private followMode(mode: AgentsGenerationMode): void {
    if (!this.dirty || this.builderMode === (mode !== "manual")) this.generationMode = mode;
  }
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
    // A save that was refused for this has said its part once both versions stand on the page, or are the same.
    $effect(() => { if (this.text.theirs || (isStaleSave(this.saveStore.error) && !this.dirty)) untrack(() => this.saveStore.reset()); });

    // Never gate this on which preview is showing. The composed text is what a
    // save leaves in `content`; a compose skipped to save a request is a save
    // that stores the wrong bytes. Composing is pure CPU on the server.
    $effect(() => {
      if (!this.hydrated || !this.builderMode) return;
      const composition = this.draftComposition;
      const timer = setTimeout(() => this.composeStore.mutate(composition), 150);
      return () => clearTimeout(timer);
    });
  }
}
