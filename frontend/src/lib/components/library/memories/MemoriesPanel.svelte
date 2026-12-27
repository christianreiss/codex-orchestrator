<script lang="ts">
  /** What the agents remember, as a list or a map. A memory opens in a sheet, where it can be read, corrected and deleted. */
  import HiddenEngineNote from "#lib/components/engines/HiddenEngineNote.svelte";
  import { Toolbar } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import MemoryForm from "#lib/components/memories/MemoryForm.svelte";
  import MemorySheet from "#lib/components/memories/MemorySheet.svelte";
  import MemoryFilters from "./MemoryFilters.svelte";
  import MemoryMap from "./MemoryMap.svelte";
  import MemoryPager from "./MemoryPager.svelte";
  import MemoryTable from "./MemoryTable.svelte";
  import { MemoriesState } from "./memories-state.svelte";

  let { createOpen = $bindable(), canCreate = $bindable() }: { createOpen: boolean; canCreate: boolean } = $props();
  const memories = new MemoriesState();
  $effect(() => { canCreate = memories.canCreate; });
  let form = $state<{ mayClose: () => Promise<boolean> }>();
  async function setCreateOpen(next: boolean) { if (next || ((await form?.mayClose()) ?? true)) createOpen = next; }
</script>

{#if memories.query.isPending || memories.matchCount > 0 || memories.hasFilters || memories.hiddenCount > 0}
  <Toolbar bind:search={memories.searchInput} searchPlaceholder="Search memories" count={memories.hasFilters && memories.query.data ? `${memories.matchCount.toLocaleString()} found` : undefined}>
    {#snippet filters()}<MemoryFilters state={memories} />{/snippet}
  </Toolbar>
{/if}
<HiddenEngineNote count={memories.hiddenCount} />
{#if memories.showMap}<MemoryMap state={memories} />{:else}<MemoryTable state={memories} />{/if}
<MemoryPager state={memories} />

<MemorySheet node={memories.selectedNode} onClose={() => memories.clearSelection()} onDelete={(memory) => memories.openDelete(memory)} />

<Sheet.Root bind:open={() => createOpen, setCreateOpen}>
  <Sheet.Content side="right" class="flex w-full flex-col sm:max-w-lg">
    <Sheet.Header><Sheet.Title>New memory</Sheet.Title></Sheet.Header>
    <MemoryForm bind:this={form} onSaved={(memory) => { createOpen = false; memories.updateUrl((url) => url.searchParams.set("node", memory.node_id)); }} onCancel={() => (createOpen = false)} />
  </Sheet.Content>
</Sheet.Root>

<ConfirmDialog
  bind:open={memories.deleteOpen}
  title={`Delete ${memories.deleteTarget?.title || memories.deleteTarget?.id || "this memory"}?`}
  description="It is gone for every agent and cannot be restored."
  confirmLabel="Delete memory"
  requireText={memories.deleteTarget?.id}
  requireTextLabel="Type its key to confirm"
  destructive
  busy={memories.deleting}
  error={memories.deleteError}
  onConfirm={() => memories.confirmDelete()}
/>
