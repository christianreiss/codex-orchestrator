<script lang="ts">
  /** The labels (or areas) a card can carry: their names on the row; opened, each can be archived and a new one added. */
  import X from "@lucide/svelte/icons/x";
  import { SettingsRow } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import type { BoardView } from "#lib/api/board.ts";
  import { BoardSave } from "./board-save.svelte.ts";

  type Props = { slug: string; kind: "label" | "area"; labels: BoardView["labels"]; onSaved: () => void };
  let { slug, kind, labels, onSaved }: Props = $props();

  const names = $derived(labels.filter((label) => label.kind === kind).map((label) => label.name));
  const value = $derived(names.length === 0 ? "None" : names.length <= 2 ? names.join(", ") : `${names[0]} and ${names.length - 1} more`);
  const save = new BoardSave();
  let name = $state("");
  async function define(input: Record<string, unknown>) {
    if (save.busy || (await save.run("board_label_define", { slug, kind, ...input })) === null) return;
    if (!input.archived) name = "";
    onSaved();
  }
</script>

<SettingsRow label={kind === "area" ? "Areas" : "Labels"} {value} pending={save.busy}>
  {#if names.length}
    <ul class="flex flex-wrap gap-1.5" aria-label={kind === "area" ? "Areas" : "Labels"}>
      {#each names as entry (entry)}
        <li class="inline-flex max-w-full items-center gap-0.5 rounded-md bg-secondary pl-2.5 text-body-sm">
          <span class="min-w-0 py-1 [overflow-wrap:anywhere]">{entry}</span>
          <button type="button" class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-hidden transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" aria-label="Archive {kind} {entry}" title="Archive" disabled={save.busy} onclick={() => void define({ name: entry, archived: true })}><X class="h-3.5 w-3.5" aria-hidden="true" /></button>
        </li>
      {/each}
    </ul>
  {/if}
  <form class="flex gap-2" onsubmit={(event) => { event.preventDefault(); if (name.trim()) void define({ name: name.trim() }); }}>
    <Input class="max-w-64" aria-label="New {kind}" placeholder="New {kind}" bind:value={name} maxlength={64} autocomplete="off" aria-invalid={save.error ? true : undefined} aria-describedby={save.error ? `board-${kind}-error` : undefined} />
    <Button type="submit" variant="outline" disabled={save.busy || !name.trim()}>Add</Button>
  </form>
  {#if save.error}<p id="board-{kind}-error" role="alert" class="text-body-sm text-destructive">{save.error}</p>{/if}
</SettingsRow>
