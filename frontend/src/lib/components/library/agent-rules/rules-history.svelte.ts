/**
 * Publishing and history for the Agent rules document: which stored version
 * hosts are handed, how many versions are kept, and previewing or restoring an
 * old version. None of it changes the draft, so none of it moves the preview.
 */
import { createMutation, useQueryClient } from "@tanstack/svelte-query";
import { agentsApi } from "#lib/api/agents.ts";
import type { AgentsVersion, AgentsVersionMeta } from "#lib/api/types.ts";
import type { RulesDocState } from "./rules-doc.svelte";

export class RulesHistoryState {
  private doc!: RulesDocState;
  private qc = useQueryClient();
  private refresh = (): Promise<void> => this.qc.invalidateQueries({ queryKey: ["agents"] });

  viewingVersion = $state<AgentsVersion | null>(null);
  versions = $derived<AgentsVersionMeta[]>(this.doc.data?.versions ?? []);
  currentVersionId = $derived(this.doc.data?.served_id ?? this.doc.data?.active_id ?? null);
  /** Hosts stay on one chosen version, whatever is saved. */
  locked = $derived(this.doc.data?.mode === "locked");
  keep = $derived(this.doc.data?.backup_limit ?? null);
  /** How many versions the limit counts. The list above names only the newest of them. */
  stored = $derived(this.doc.data?.prunable_count ?? this.versions.length);

  private serveStore = createMutation(() => ({
    mutationFn: (payload: { mode: "latest" | "locked"; version_id: number | null }) => agentsApi.serve(payload),
    onSuccess: (_result, payload) => {
      if (payload.mode === "latest") this.doc.savedWhileLockedId = null;
      this.viewingVersion = null;
      void this.refresh();
    },
  }));
  private retentionStore = createMutation(() => ({
    mutationFn: (backup_limit: number) => agentsApi.retention({ backup_limit }),
    onSuccess: this.refresh,
  }));
  private versionStore = createMutation(() => ({
    mutationFn: (id: number) => agentsApi.getVersion(id),
    onSuccess: (data) => { this.viewingVersion = data; },
  }));
  private revertStore = createMutation(() => ({
    mutationFn: (id: number) => agentsApi.revert({ version_id: id }),
    onSuccess: (result) => {
      // From the mutation's own result: the invalidated query answers later, and
      // the editor would show the text from before the restore until then.
      this.doc.adopt(result);
      this.viewingVersion = null;
      void this.refresh();
    },
  }));

  get serving(): boolean { return this.serveStore.isPending; }
  get savingRetention(): boolean { return this.retentionStore.isPending; }
  get savedRetention(): boolean { return this.retentionStore.isSuccess; }
  get loadingVersion(): boolean { return this.versionStore.isPending; }
  get reverting(): boolean { return this.revertStore.isPending; }

  constructor(doc: RulesDocState) {
    this.doc = doc;
  }

  serveLatest(): void {
    this.serveStore.mutate({ mode: "latest", version_id: null });
  }
  lockTo(id: number): void {
    this.serveStore.mutate({ mode: "locked", version_id: id });
  }
  saveRetention(limit: number, onSaved: () => void): void {
    this.retentionStore.mutate(limit, { onSuccess: onSaved });
  }
  loadVersion(id: number): void {
    this.versionStore.mutate(id);
  }
  closeVersion(): void {
    this.viewingVersion = null;
  }
  makeVersionCurrent(): void {
    if (this.viewingVersion) this.revertStore.mutate(this.viewingVersion.id);
  }
}
