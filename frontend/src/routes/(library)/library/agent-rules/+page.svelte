<script lang="ts">
  import DraftGuard from "#lib/components/page/DraftGuard.svelte";
  import SaveState from "#lib/components/page/SaveState.svelte";
  import Eye from "@lucide/svelte/icons/eye";
  import History from "@lucide/svelte/icons/history";
  import Save from "@lucide/svelte/icons/save";
  import { authStore } from "#lib/stores/auth.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { relativeTime, formatBytes } from "#lib/utils/format.ts";
  import { PageShell, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import LibraryTypeSwitch from "#lib/components/library/LibraryTypeSwitch.svelte";
  import AdvancedPanel from "#lib/components/library/agent-rules/AdvancedPanel.svelte";
  import CustomInstructions from "#lib/components/library/agent-rules/CustomInstructions.svelte";
  import EffectivePreviewDialog from "#lib/components/library/agent-rules/EffectivePreviewDialog.svelte";
  import HandWritten from "#lib/components/library/agent-rules/HandWritten.svelte";
  import HistorySheet from "#lib/components/library/agent-rules/HistorySheet.svelte";
  import LivePreview from "#lib/components/library/agent-rules/LivePreview.svelte";
  import ModulePicker from "#lib/components/library/agent-rules/ModulePicker.svelte";
  import PostureSection from "#lib/components/library/agent-rules/PostureSection.svelte";
  import VersionDialog from "#lib/components/library/agent-rules/VersionDialog.svelte";
  import { GENERATION_MODES, RulesDocState } from "#lib/components/library/agent-rules/rules-doc.svelte.ts";
  import { RulesHistoryState } from "#lib/components/library/agent-rules/rules-history.svelte.ts";
  import { RulesPostureState } from "#lib/components/library/agent-rules/rules-posture.svelte.ts";
  import { RulesPreviewState } from "#lib/components/library/agent-rules/rules-preview.svelte.ts";

  const doc = new RulesDocState();
  const posture = new RulesPostureState();
  const history = new RulesHistoryState(doc);
  const preview = new RulesPreviewState(doc, posture);

  let historyOpen = $state(false);
  const data = $derived(doc.data);
  const canManage = $derived($authStore.can("content.manage"));
  const lockedNote = $derived(data?.mode === "locked" && doc.savedWhileLockedId !== null && doc.savedWhileLockedId !== history.currentVersionId);
  const modeLabel = $derived(GENERATION_MODES.find((entry) => entry.id === doc.modeConfirmTarget)?.label ?? "");
</script>

<DraftGuard dirty={doc.dirty} />
<PageShell
  title="Agent rules"
  description="The instructions every agent in the fleet starts from (fleet instructions, served as AGENTS.md or CLAUDE.md). Per-host guidance is added when it is served."
  width="wide"
>
  {#snippet actions()}
    <Button variant="outline" onclick={() => (preview.renderedPreviewOpen = true)} disabled={preview.hostsPending || preview.previewHosts.length === 0}>
      <Eye class="h-4 w-4" />
      Preview effective draft
    </Button>
    <Button variant="outline" onclick={() => (historyOpen = true)}>
      <History class="h-4 w-4" />
      History &amp; publishing
    </Button>
    <Button onclick={() => doc.save()} disabled={doc.saving || doc.composing || !doc.hydrated || !canManage} title={canManage ? undefined : "Needs content.manage"}>
      <Save class="h-4 w-4" />
      {doc.saving ? "Saving…" : "Save agent rules"}
    </Button>
  {/snippet}
  {#snippet subheader()}
    <LibraryTypeSwitch active="agent-rules" />
    {#if data}
      <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-body-sm text-muted-foreground">
        <span>Version <span class="font-mono text-foreground">#{history.currentVersionId ?? "—"}</span></span>
        <span aria-hidden="true">·</span>
        {#if data.mode === "locked"}
          <Button
            variant="outline"
            size="sm"
            class="h-6 px-2 text-caption"
            title="Hosts are locked to this version, whatever you save. Click to serve the newest version instead."
            disabled={history.serving || !canManage}
            onclick={() => history.serveLatest()}
          >
            Locked at #{history.currentVersionId ?? "?"} · Serve latest
          </Button>
        {:else}
          <span title="Serve mode: which stored version hosts are handed">serving latest</span>
        {/if}
        <span aria-hidden="true">·</span>
        <span>{formatBytes(data.size_bytes ?? 0)}</span>
        <span aria-hidden="true">·</span>
        <span>Updated {data.updated_at ? relativeTime(data.updated_at) : "—"}</span>
        {#if doc.serverSha}
          <span aria-hidden="true">·</span>
          <span class="font-mono" title={doc.serverSha}>sha256: {doc.serverSha.slice(0, 12)}…</span>
        {/if}
      </p>
    {/if}
  {/snippet}

  <SaveState dirty={doc.dirty} pending={doc.saving} error={doc.saveError} saved={doc.saved} />
  {#if lockedNote}
    <div class="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning-muted px-3 py-2 text-body-sm text-warning-muted-foreground" role="status">
      <span>Saved as #{doc.savedWhileLockedId}. Hosts still get #{history.currentVersionId} (locked).</span>
      <Button size="sm" variant="outline" disabled={history.serving || !canManage} onclick={() => history.serveLatest()}>Serve latest</Button>
    </div>
  {/if}
  {#if !canManage}
    <p class="text-body-sm text-muted-foreground">Read-only: your role cannot change the Library.</p>
  {/if}
  {#if doc.query.isError}
    <StateBlock
      state="error"
      cause={doc.query.error}
      message={doc.query.error instanceof Error ? doc.query.error.message : "Failed to load AGENTS.md"}
      onRetry={() => void doc.query.refetch()}
    />
  {:else if doc.query.isLoading || !doc.hydrated}
    <StateBlock state="loading" rows={6} />
  {:else}
    <div class="grid gap-6 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div class="min-w-0 space-y-6">
        <!-- The posture is not part of the document, so it stays editable in every mode. -->
        <fieldset class="contents" disabled={!canManage}>
          {#if doc.builderMode}
            <ModulePicker {doc} {preview} />
          {/if}
          <PostureSection {posture} {preview} />
          {#if doc.builderMode}
            <CustomInstructions {doc} {preview} />
          {:else}
            <HandWritten {doc} {preview} />
          {/if}
        </fieldset>
        <AdvancedPanel {doc} />
      </div>
      <div class="min-w-0 xl:sticky xl:top-20 xl:self-start">
        <LivePreview {doc} {preview} />
      </div>
    </div>
  {/if}
</PageShell>

<ConfirmDialog
  bind:open={doc.modeConfirmOpen}
  title={`Switch the whole fleet to ${modeLabel}?`}
  description={doc.modeConfirmTarget === "manual"
    ? "Hosts get the hand-written document from now on, starting from the document served today. Unsaved edits in the editor are replaced."
    : "This applies to the whole fleet at once. Unsaved edits in the editor are not saved."}
  confirmLabel={`Switch to ${modeLabel}`}
  busy={doc.modePending}
  onConfirm={() => doc.confirmGenerationMode()}
/>

<HistorySheet bind:open={historyOpen} {history} />
<VersionDialog {history} />
<EffectivePreviewDialog {preview} />
