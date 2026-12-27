<script lang="ts">
  /**
   * The rules every agent starts from. The document is the page; what shapes it stands beside it, and one
   * Save stores whatever was changed.
   */
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import History from "@lucide/svelte/icons/history";
  import Lock from "@lucide/svelte/icons/lock";
  import SlidersHorizontal from "@lucide/svelte/icons/sliders-horizontal";
  import { readOnlyReason } from "#lib/auth/capabilities.ts";
  import Conflict from "#lib/components/library/Conflict.svelte";
  import EditorFrame from "#lib/components/library/EditorFrame.svelte";
  import LibraryTypeSwitch from "#lib/components/library/LibraryTypeSwitch.svelte";
  import HistorySheet from "#lib/components/library/agent-rules/HistorySheet.svelte";
  import RulesControls from "#lib/components/library/agent-rules/RulesControls.svelte";
  import RulesText from "#lib/components/library/agent-rules/RulesText.svelte";
  import VersionDialog from "#lib/components/library/agent-rules/VersionDialog.svelte";
  import { GENERATION_MODES, RulesDocState } from "#lib/components/library/agent-rules/rules-doc.svelte.ts";
  import { RulesHistoryState } from "#lib/components/library/agent-rules/rules-history.svelte.ts";
  import { RulesPostureState } from "#lib/components/library/agent-rules/rules-posture.svelte.ts";
  import { RulesPreviewState } from "#lib/components/library/agent-rules/rules-preview.svelte.ts";
  import { ANSWER_LENGTHS, freedomLabel } from "#lib/components/library/agent-rules/rules-words.ts";
  import { IconAction, Notice, ReadOnly, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { authStore } from "#lib/stores/auth.ts";

  const doc = new RulesDocState();
  const posture = new RulesPostureState();
  const history = new RulesHistoryState(doc);
  const preview = new RulesPreviewState(doc, posture);

  let text = $state<{ show: (key: string) => void }>();
  let sideOpen = $state(false);
  let historyOpen = $state(false);
  let widenOpen = $state(false);

  const canManage = $derived($authStore.can("content.manage"));
  const dirty = $derived(doc.dirty || posture.dirty);
  const saving = $derived(doc.saving || posture.saving);
  const modeLabel = $derived(GENERATION_MODES.find((entry) => entry.id === doc.modeConfirmTarget)?.label ?? "");
  /** The controls in a few words, where they are behind this line instead of beside the text. */
  const summary = $derived([
    doc.generationMode === "managed" ? `${doc.enabledModules.length} of ${doc.data?.builder_catalog?.modules.length ?? 0} parts` : doc.generationMode === "off" ? "Parts are off" : "Written by hand",
    freedomLabel(posture.catalog?.presets ?? [], posture.levels),
    `${ANSWER_LENGTHS[posture.verbosity]?.label ?? "Full"} answers`,
  ].join(" · "));

  function save() {
    if (posture.widened.length && !widenOpen) { widenOpen = true; return; }
    widenOpen = false;
    if (doc.unsaved) doc.save();
    posture.save();
  }
  function undo() {
    doc.reset();
    posture.reset();
  }
  function show(key: string) {
    sideOpen = false;
    text?.show(key);
  }
</script>

{#snippet controls()}<RulesControls {doc} {posture} {preview} readonly={!canManage} onShow={show} />{/snippet}

<EditorFrame title="Library" width="default" {dirty} pending={saving} saved={doc.saved || posture.saved} savedLabel={doc.saved ? doc.savedLabel : undefined} error={doc.error ?? posture.error} onUndo={undo} side={doc.hydrated ? controls : undefined} sideLabel="Rules" bind:sideOpen>
  {#snippet subheader()}<LibraryTypeSwitch active="agent-rules" />{/snippet}
  {#snippet actions()}
    {#if doc.hydrated || !doc.query.isError}
      <IconAction label="History & publishing" onclick={() => (historyOpen = true)}><History /></IconAction>
      <Button onclick={save} disabled={saving || !canManage || !(doc.unsaved || posture.dirty) || !!doc.text.theirs} title={canManage ? undefined : readOnlyReason("content.manage")}><span>Save{" "}<span class="max-sm:sr-only">agent rules</span></span></Button>
    {/if}
  {/snippet}
  {#snippet notices()}
    {#if !canManage}<ReadOnly needs="content.manage" />{/if}
    {#if doc.hydrated && doc.query.isError}<StateBlock state="stale" cause={doc.query.error} message="Could not refresh the agent rules" onRetry={() => void doc.query.refetch()} />{/if}
    <Conflict doc={doc.text} what="These rules" />
    {#if history.locked}
      <div role="status">
        <Notice icon={Lock} tone={doc.savedWhileLockedId ? "warning" : "neutral"} title={doc.savedWhileLockedId ? `Saved as #${doc.savedWhileLockedId}. Hosts still get #${history.currentVersionId ?? "?"} (locked).` : `Hosts are locked to version #${history.currentVersionId ?? "?"}`} description={doc.savedWhileLockedId ? undefined : "They keep it, whatever you save here."}>
          {#snippet action()}<Button size="sm" variant="outline" disabled={history.serving || !canManage} onclick={() => history.serveLatest()}>Serve latest</Button>{/snippet}
        </Notice>
      </div>
    {/if}
    {#if doc.hydrated && doc.builderMode && !doc.documentIsBuilt}
      <Notice title="This draft is not saved yet" description={`The stored version was written by hand${doc.customInstructions === doc.text.base?.value.content.trim() ? "; its text is under Custom instructions" : ""}.`} />
    {/if}
  {/snippet}
  {#snippet children(room)}
    {#if !doc.hydrated && doc.query.isError}
      <div class="py-6"><StateBlock state="error" cause={doc.query.error} message="Could not load the agent rules" onRetry={() => void doc.query.refetch()} /></div>
    {:else if !doc.hydrated}
      <div class="py-6"><StateBlock state="loading" message="Loading the agent rules" rows={10} tail={false} /></div>
    {:else}
      {#if !room.beside}
        <button type="button" class="flex min-h-11 w-full items-center gap-2.5 border-b text-left text-body outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring" aria-haspopup="dialog" onclick={() => (sideOpen = true)}>
          <SlidersHorizontal class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span class="sr-only">Change the rules: </span><span class="min-w-0 flex-1 truncate">{summary}</span><ChevronRight class="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      {/if}
      <RulesText bind:this={text} {doc} {preview} {history} filled={room.filled} readonly={!canManage} />
    {/if}
  {/snippet}
</EditorFrame>

<HistorySheet bind:open={historyOpen} {history} readonly={!canManage} />
<VersionDialog {history} dirty={doc.text.dirty} readonly={!canManage} />

<ConfirmDialog
  bind:open={doc.modeConfirmOpen}
  title={`Switch the whole fleet to ${modeLabel}?`}
  description="This applies to the whole fleet at once. Your unsaved edits stay here and are not saved."
  confirmLabel={`Switch to ${modeLabel}`}
  busy={doc.modePending}
  onConfirm={() => doc.confirmGenerationMode()}
/>

<ConfirmDialog bind:open={widenOpen} title="Give agents more freedom?" description="Every host gets this from its next session on." confirmLabel="Save agent rules" onConfirm={save}>
  <ul class="space-y-2 text-body">
    {#each posture.widened as area (area.id)}
      <li><span class="font-medium">{area.label}</span><span class="block text-body-sm text-muted-foreground">{area.to}, until now: {area.from}</span></li>
    {/each}
  </ul>
</ConfirmDialog>
