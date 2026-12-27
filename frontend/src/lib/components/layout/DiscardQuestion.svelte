<script lang="ts">
  /**
   * The shell's question before unsaved work goes (`askDiscard`, `DraftGuard`). Its box is made anew for every
   * question: overlays lie in the order they were mounted, and this one covers the sheet it asks about.
   */
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { discardQuestion } from "#lib/utils/discard.svelte.ts";
</script>

{#key discardQuestion.latest}
  {#if discardQuestion.latest}
    <ConfirmDialog
      bind:open={() => discardQuestion.current !== null, (next) => { if (!next) discardQuestion.current?.answer(false); }}
      title={discardQuestion.latest.title}
      cancelLabel="Keep editing"
      confirmLabel="Discard"
      destructive
      onConfirm={() => discardQuestion.current?.answer(true)}
    />
  {/if}
{/key}
