<script lang="ts">
  /** Everything that narrows the board, behind one button. On a phone the choice between board and list is in here too. */
  import { FilterMenu, FilterOptions } from "#lib/components/page/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import type { BoardView } from "#lib/api/board.ts";
  import { PRIO_OPTIONS } from "./board-model.ts";

  type Filters = { column: string; prio: string; label: string; holder: string; waiting: string };
  type Props = { filters: Filters; board: BoardView; view: "board" | "list"; onView?: (view: "board" | "list") => void };
  let { filters, board, view, onView }: Props = $props();

  const labels = $derived(board.labels.filter((label) => label.kind === "label"));
  // A phone's board shows one lane at a time and has its own picker for it.
  const selects = $derived([
    ...(onView && view === "board" ? [] : [{ key: "column" as const, label: "Lane", options: [{ value: "", label: "Any lane" }, ...board.columns.map((column) => ({ value: column.key, label: column.title }))] }]),
    { key: "prio" as const, label: "Priority", options: [{ value: "", label: "Any priority" }, ...PRIO_OPTIONS] },
    ...(labels.length ? [{ key: "label" as const, label: "Label", options: [{ value: "", label: "Any label" }, ...labels.map((label) => ({ value: label.name, label: label.name }))] }] : []),
    { key: "holder" as const, label: "Holder", options: [{ value: "", label: "Anyone" }, { value: "mine", label: "Me" }, { value: "free", label: "Nobody" }] },
  ]);
  const active = $derived(selects.filter((select) => filters[select.key]).length + (filters.waiting ? 1 : 0));
  const clear = () => { for (const key of ["column", "prio", "label", "holder", "waiting"] as const) filters[key] = ""; };
</script>

<FilterMenu {active} onClear={clear}>
  {#if onView}<FilterOptions label="View" options={[{ value: "list", label: "List" }, { value: "board", label: "Board, one lane at a time" }]} value={view} onChange={onView} />{/if}
  <FilterOptions label="Show" options={[{ value: "me", label: "Waiting for me" }]} value={filters.waiting ? ["me"] : []} onChange={() => (filters.waiting = filters.waiting ? "" : "me")} />
  <div class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
    {#each selects as select (select.key)}
      <Label for="board-filter-{select.key}" class="font-normal text-muted-foreground">{select.label}</Label>
      <SimpleSelect id="board-filter-{select.key}" class="w-full min-w-0" options={select.options} value={filters[select.key]} onValueChange={(value) => (filters[select.key] = value)} />
    {/each}
  </div>
</FilterMenu>
