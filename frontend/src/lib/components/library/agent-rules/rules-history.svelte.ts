/**
 * Publishing and history for the Agent rules document: which stored version
 * hosts are handed (serve mode), how many versions are kept, and previewing or
 * restoring an old version. None of it changes the draft, so none of it moves
 * the live preview.
 */
import { untrack } from "svelte";
import { createMutation, useQueryClient } from "@tanstack/svelte-query";
import { toast } from "svelte-sonner";
import { agentsApi } from "#lib/api/agents.ts";
import { ApiError } from "#lib/api/client.ts";
import type { AgentsVersion, AgentsVersionMeta } from "#lib/api/types.ts";
import type { RulesDocState } from "./rules-doc.svelte";

export class RulesHistoryState {
  private doc!: RulesDocState;
  private qc = useQueryClient();

  serveMode = $state<"latest" | "locked">("latest");
  serveLockedId = $state<number | null>(null);
  /** The serve mode the server reported last, which the selection was taken from. */
  private serveSynced: { mode: "latest" | "locked"; id: number | null } | null = null;
  retentionInput = $state<number>(20);
  private retentionHydrated = false;
  viewingVersion = $state<AgentsVersion | null>(null);

  versions = $derived<AgentsVersionMeta[]>(this.doc.data?.versions ?? []);
  currentVersionId = $derived(this.doc.data?.served_id ?? this.doc.data?.active_id ?? null);

  private serveStore = createMutation(() => ({
      mutationFn: (payload: { mode: "latest" | "locked"; version_id?: number | null }) => agentsApi.serve(payload),
      onSuccess: (_result, payload) => {
        toast.success(payload.mode === "latest" ? "Hosts now get the latest version" : "Serve mode updated");
        if (payload.mode === "latest") this.doc.savedWhileLockedId = null;
        void this.qc.invalidateQueries({ queryKey: ["agents"] });
      },
      onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to update serve mode"),
    }));

  private retentionStore = createMutation(() => ({
      mutationFn: () => agentsApi.retention({ backup_limit: this.retentionInput }),
      onSuccess: () => {
        toast.success("Retention updated");
        void this.qc.invalidateQueries({ queryKey: ["agents"] });
      },
      onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to update retention"),
    }));

  private versionStore = createMutation(() => ({
      mutationFn: (id: number) => agentsApi.getVersion(id),
      onSuccess: (data) => (this.viewingVersion = data),
      onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to load version"),
    }));

  private revertStore = createMutation(() => ({
      mutationFn: (id: number) => agentsApi.revert({ version_id: id }),
      onSuccess: (result) => {
        // Hydrate from the mutation's own result rather than waiting on the
        // invalidated query: that refetch is async, so the re-hydration effect
        // could fire first against stale cached data and leave the editor
        // showing pre-restore content while the version list looks correct.
        this.doc.content = result.content ?? "";
        this.doc.serverSha = result.sha256 ?? null;
        // The mode is fleet state, not document state: restoring an old version
        // restores its prose, never a mode the operator did not ask for.
        this.doc.hydrateBuilder(result);
        this.doc.hydrated = true;
        toast.success("Restored version");
        this.viewingVersion = null;
        void this.qc.invalidateQueries({ queryKey: ["agents"] });
      },
      onError: (err: unknown) => toast.error(err instanceof ApiError ? err.message : "Failed to restore"),
    }));

  /** The fleet's current serve mode, as the server last reported it. */
  get serverMode(): "latest" | "locked" | null {
    const mode = this.doc.data?.mode;
    return mode === "latest" || mode === "locked" ? mode : null;
  }

  get serving() {
    return this.serveStore.isPending;
  }
  get savingRetention() {
    return this.retentionStore.isPending;
  }
  get loadingVersion() {
    return this.versionStore.isPending;
  }
  get reverting() {
    return this.revertStore.isPending;
  }

  constructor(doc: RulesDocState) {
    this.doc = doc;
    // Follow the server's serve mode whenever it changes ("Make current"
    // switches it to Latest, another operator may lock it), unless the
    // operator has an unapplied selection here, which is kept.
    $effect(() => {
      const data = this.doc.data;
      if (data?.mode !== "latest" && data?.mode !== "locked") return;
      const mode: "latest" | "locked" = data.mode === "locked" ? "locked" : "latest";
      const next = { mode, id: data.served_id ?? data.active_id ?? null };
      untrack(() => {
        const prev = this.serveSynced;
        const untouched = !prev || (this.serveMode === prev.mode && this.serveLockedId === prev.id);
        if (untouched) {
          this.serveMode = next.mode;
          this.serveLockedId = next.id;
        }
        this.serveSynced = next;
      });
    });
    $effect(() => {
      const limit = this.doc.data?.backup_limit;
      if (typeof limit === "number" && !this.retentionHydrated) {
        this.retentionInput = limit;
        this.retentionHydrated = true;
      }
    });
  }

  applyServeMode() {
    if (this.serveMode === "locked" && (!this.serveLockedId || this.serveLockedId <= 0)) {
      toast.error("Pick a version to lock to");
      return;
    }
    this.serveStore.mutate({
      mode: this.serveMode,
      version_id: this.serveMode === "locked" ? this.serveLockedId : null,
    });
  }
  /** One click from the page header: stop serving a locked version and hand hosts the newest one. */
  serveLatest() {
    this.serveStore.mutate({ mode: "latest", version_id: null });
  }
  saveRetention() {
    this.retentionStore.mutate();
  }
  loadVersion(id: number) {
    this.versionStore.mutate(id);
  }
  closeVersion() {
    this.viewingVersion = null;
  }
  makeVersionCurrent() {
    if (this.viewingVersion) this.revertStore.mutate(this.viewingVersion.id);
  }
}
