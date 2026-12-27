<script lang="ts">
  /** One project's board settings, for `projects.manage`. Every row says what is set and opens its editor in place; a refusal stays beside what caused it. */
  import { useQueryClient } from "@tanstack/svelte-query";
  import { DraftGuard, SettingsGroup } from "#lib/components/page/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { boardKeys, type BoardView } from "#lib/api/board.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import BoardValueRow from "./settings/BoardValueRow.svelte";
  import ExportsRow from "./settings/ExportsRow.svelte";
  import ImportRow from "./settings/ImportRow.svelte";
  import LabelsRow from "./settings/LabelsRow.svelte";
  import LaneRows from "./settings/LaneRows.svelte";

  type Props = { open: boolean; slug: string; board: BoardView; nameOf: (id: string) => string };
  let { open = $bindable(), slug, board, nameOf }: Props = $props();

  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: boardKeys.all });

  let drafts = $state({ title: false, ttl: false, grace: false, lanes: false });
  const dirty = $derived(open && Object.values(drafts).some(Boolean));
  async function setOpen(next: boolean) {
    if (!next && dirty && !(await askDiscard("Discard your changes to the board settings?"))) return;
    open = next;
    if (!next) drafts = { title: false, ttl: false, grace: false, lanes: false };
  }
</script>

<DraftGuard {dirty} />
<Sheet.Root bind:open={() => open, setOpen}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-6 sm:max-w-xl" focusSelf>
    <Sheet.Header>
      <Sheet.Title>Board settings</Sheet.Title>
      <Sheet.Description>{board.template === "evidence" ? "Evidence board: fixed lanes and rules" : `Free board${board.preset ? `, started with the ${board.preset} lanes` : ""}`}</Sheet.Description>
    </Sheet.Header>

    <SettingsGroup title="Board" hideTitle>
      <BoardValueRow {slug} field="title" label="Title" stored={board.board.title} bind:dirty={drafts.title} onSaved={refresh} />
      <LabelsRow {slug} kind="label" labels={board.labels} onSaved={refresh} />
      <LabelsRow {slug} kind="area" labels={board.labels} onSaved={refresh} />
      <BoardValueRow {slug} field="lease_ttl_seconds" label="Lease lifetime" stored={board.settings.lease_ttl_seconds} bind:dirty={drafts.ttl} onSaved={refresh}>
        {#snippet info()}<p>How long an agent holds a card without a sign of life. A connected agent keeps it.</p>{/snippet}
      </BoardValueRow>
      <BoardValueRow {slug} field="disconnect_grace_seconds" label="Grace after a disconnect" stored={board.settings.disconnect_grace_seconds} bind:dirty={drafts.grace} onSaved={refresh}>
        {#snippet info()}<p>An agent that disconnected loses its card this long after it left.</p>{/snippet}
      </BoardValueRow>
    </SettingsGroup>

    <LaneRows {slug} {board} bind:dirty={drafts.lanes} onSaved={refresh} />

    <SettingsGroup title="Import and export">
      <ImportRow {slug} {nameOf} onImported={refresh} />
      <ExportsRow {slug} />
    </SettingsGroup>
  </Sheet.Content>
</Sheet.Root>
