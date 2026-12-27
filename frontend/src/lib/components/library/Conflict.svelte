<script lang="ts">
  /** Somebody else stored the document that is being written here: nothing merges by itself, the operator picks one (INT-3). */
  import { DraftGuard, Notice } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import type { DraftState } from "./document-draft.svelte";

  type Props = {
    /** "This skill". */
    what: string;
    doc: DraftState;
  };
  let { what, doc }: Props = $props();
</script>

<!-- Also what is not on screen: the own words while theirs are shown, or those of an editor that is closed. -->
<DraftGuard dirty={doc.dirty || !!doc.mine} />
{#if doc.theirs}
  <div role="alert">
    <Notice tone="warning" title="{what} changed elsewhere while you edited">
      {#snippet action()}
        <Button size="sm" variant="outline" onclick={() => doc.showTheirs()}>Show their version</Button>
        <Button size="sm" variant="outline" onclick={() => doc.keepMine()}>Keep mine</Button>
      {/snippet}
    </Notice>
  </div>
{:else if doc.mine}
  <div role="status">
    <Notice title="This is their version">
      {#snippet action()}<Button size="sm" variant="outline" onclick={() => doc.backToMine()}>Back to mine</Button>{/snippet}
    </Notice>
  </div>
{/if}
