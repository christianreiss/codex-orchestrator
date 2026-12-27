<script lang="ts">
  /** The lanes in board order, each a row that opens its editor. Moving goes by menu, never by dragging alone. */
  import { flip } from "svelte/animate";
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import RowActions from "#lib/components/data-table/RowActions.svelte";
  import { SettingsGroup, SettingsRow } from "#lib/components/page/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import type { BoardColumn, BoardView } from "#lib/api/board.ts";
  import { motionMs } from "#lib/utils/motion.ts";
  import { BoardSave } from "./board-save.svelte.ts";
  import LaneEditor from "./LaneEditor.svelte";
  import { laneEdited, laneFacts, type LaneEdit } from "./setting-words.ts";

  type Props = { slug: string; board: BoardView; dirty?: boolean; onSaved: () => void };
  let { slug, board, dirty = $bindable(false), onSaved }: Props = $props();

  const columns = $derived(board.columns);
  const fixedBoard = $derived(board.template === "evidence");
  const NEW = "\u0000new";
  let open = $state<string | null>(null);
  /** What is typed per lane. Only one row is open at a time, and folding one must not lose its text. */
  let edits = $state<Record<string, LaneEdit | undefined>>({});
  $effect(() => { dirty = [...columns.map((column) => column.key), NEW].some((key) => laneEdited(edits[key])); });

  const order = new BoardSave();
  let moved = $state<string | null>(null);
  async function move(column: BoardColumn, to: "up" | "down") {
    moved = column.key;
    if ((await order.run("board_column_upsert", { slug, column: column.key, move: to })) !== null) onSaved();
  }

  const removal = new BoardSave();
  let deleting = $state.raw<BoardColumn | null>(null);
  let deleteOpen = $state(false);
  async function remove() {
    if (!deleting || (await removal.run("board_column_delete", { slug, column: deleting.key })) === null) return;
    deleteOpen = false;
    onSaved();
  }
  const saved = () => { open = null; onSaved(); };
</script>

<SettingsGroup title="Lanes" description={fixedBoard ? "This template keeps its lanes. Their titles and limits can change." : undefined}>
  {#each columns as column, index (column.id)}
    {@const fixed = column.template_locked || fixedBoard}
    <div animate:flip={{ duration: motionMs(200) }}>
      <SettingsRow
        label={column.title}
        description={laneFacts(column, columns)}
        expandable
        dirty={laneEdited(edits[column.key])}
        pending={order.busy && moved === column.key}
        error={moved === column.key ? order.error : null}
        control={fixed ? undefined : steps}
        bind:open={() => open === column.key, (next) => (open = next ? column.key : null)}
      >
        <LaneEditor {slug} {column} {columns} {fixed} bind:edit={edits[column.key]} onSaved={saved} />
      </SettingsRow>
      {#snippet steps()}
        <RowActions
          label="Move or delete {column.title}"
          actions={[
            { label: "Move up", icon: ArrowUp, disabled: index === 0 || order.busy, onClick: () => void move(column, "up") },
            { label: "Move down", icon: ArrowDown, disabled: index === columns.length - 1 || order.busy, onClick: () => void move(column, "down") },
            { label: "Delete lane", icon: Trash2, destructive: true, onClick: () => { deleting = column; removal.reset(); deleteOpen = true; } },
          ]}
        />
      {/snippet}
    </div>
  {/each}
  {#if !fixedBoard}
    <SettingsRow label="Add a lane" icon={Plus} dirty={laneEdited(edits[NEW])} bind:open={() => open === NEW, (next) => (open = next ? NEW : null)}>
      <LaneEditor {slug} {columns} bind:edit={edits[NEW]} onSaved={saved} />
    </SettingsRow>
  {/if}
</SettingsGroup>

<ConfirmDialog
  bind:open={deleteOpen}
  title={`Delete lane “${deleting?.title ?? ""}”?`}
  description="Only an empty lane can go; archived cards count too. Lanes that led to it lead nowhere."
  confirmLabel="Delete lane"
  busyLabel="Deleting…"
  destructive
  busy={removal.busy}
  error={removal.error}
  onConfirm={() => void remove()}
/>
