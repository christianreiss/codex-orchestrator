<script lang="ts">
  /**
   * One note or file beside the list, to read; "Edit" turns the same sheet into its editor. A file's
   * contents are fetched when it is opened, so the list stays small. Bytes that are no picture cannot be
   * read here, so such a file opens in the editor.
   */
  import { createQuery } from "@tanstack/svelte-query";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import BoardText from "#lib/components/board/BoardText.svelte";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { fetchFile, projectKeys } from "#lib/api/projects.ts";
  import { askDiscard } from "#lib/utils/discard.svelte.ts";
  import { formatBytes } from "#lib/utils/format.ts";
  import FileEditor from "./FileEditor.svelte";
  import NoteEditor from "./NoteEditor.svelte";
  import { readingOf, type DocRow } from "./documents-model.ts";

  type Props = { slug: string; open: boolean; /** The document to read, or the kind of a new one. */ doc: DocRow | "note" | "file" | null; canWrite: boolean; onDelete: (row: DocRow) => void };
  let { slug, open = $bindable(), doc, canWrite, onDelete }: Props = $props();

  const row = $derived(doc && typeof doc === "object" ? doc : null);
  const kind = $derived(typeof doc === "string" ? doc : (row?.kind ?? "note"));
  const fileId = $derived(row?.kind === "file" ? row.id : null);
  // An agent may have saved it a moment ago, so an old copy is never shown as the current one.
  const stored = createQuery(() => ({
    queryKey: [...projectKeys.files(slug), fileId],
    queryFn: () => fetchFile(slug, fileId!).then((answer) => answer.file),
    enabled: open && fileId !== null,
    gcTime: 0,
  }));
  const file = $derived(fileId === null ? null : (stored.data ?? null));
  const reading = $derived(file && readingOf(file));

  let wanted = $state(false);
  let dirty = $state(false);
  // A refresh brings the same document as a new object: only another document, or opening it again, starts over.
  const identity = $derived(row?.key ?? kind);
  $effect(() => { void identity; if (open) { wanted = false; dirty = false; } });
  const editing = $derived(!!doc && (!row || (canWrite && (wanted || reading === "bytes"))));
  /** Reading comes back after an edit; a new document and plain bytes have nothing to go back to. */
  const readable = $derived(!!row && reading !== "bytes");

  const mayLeave = async () => !dirty || (await askDiscard(row ? `Discard your changes to this ${kind}?` : `Discard the new ${kind}?`));
  async function setOpen(next: boolean) { if (next || (await mayLeave())) { open = next; if (!next) dirty = false; } }
  async function leave() { if (!(await mayLeave())) return; dirty = false; if (readable) wanted = false; else open = false; }
  function done() { dirty = false; if (readable) wanted = false; else open = false; }
</script>

<Sheet.Root bind:open={() => open, setOpen}>
  <Sheet.Content side="right" class="flex w-full flex-col gap-5 sm:max-w-3xl" focusSelf={!!row}>
    <Sheet.Header>
      {#if editing}
        <Sheet.Title>{row ? "Edit" : "New"} {kind}</Sheet.Title>
        <Sheet.Description class={row ? "[overflow-wrap:anywhere]" : "sr-only"}>{row?.name ?? `A new ${kind} for this project`}</Sheet.Description>
      {:else if row}
        <Sheet.Title class="[overflow-wrap:anywhere]">{row.name}</Sheet.Title>
        <Sheet.Description>{#if row.kind === "file"}{row.file.description ? `${row.file.description} · ` : ""}{formatBytes(row.file.size_bytes)}{" · "}{/if}Changed <Timestamp value={row.updatedAt} fallback="at an unknown time" /></Sheet.Description>
      {/if}
    </Sheet.Header>

    {#if editing && kind === "note"}{#key row?.key}<NoteEditor bind:dirty {slug} note={row?.kind === "note" ? row.note : null} onDone={done} onCancel={leave} />{/key}
    {:else if editing}{#key row?.key}<FileEditor bind:dirty {slug} {file} onDone={done} onCancel={leave} onDelete={row && !readable ? () => onDelete(row) : undefined} />{/key}
    {:else if row}
      <div class="min-w-0 flex-1">
        {#if row.kind === "note"}<BoardText text={row.note.body} class="max-w-none" />
        {:else if stored.isError && !file}<StateBlock state="error" cause={stored.error} message={`Could not load the file: ${stored.error.message}`} onRetry={() => void stored.refetch()} />
        {:else if !file}<StateBlock state="loading" message="Loading the file" rows={8} />
        {:else if reading === "markdown"}<BoardText text={file.content} class="max-w-none" />
        {:else if reading === "text"}<pre class="overflow-x-auto whitespace-pre font-mono text-body-sm leading-relaxed">{file.content}</pre>
        {:else if reading === "image"}<img class="max-w-full rounded-lg" src="data:{file.mime_type};base64,{file.content}" alt={file.stored_name} />
        {:else if reading === "bytes"}<StateBlock state="empty" message="This file is not text" description="Agents and hosts can still use it." />
        {:else}<StateBlock state="error" message="The server sent this file in a form the console does not know" onRetry={() => void stored.refetch()} />{/if}
      </div>
      {#if canWrite}
        <Sheet.Footer>
          <Button variant="ghost" class="-ml-3 mr-auto hover:text-destructive" onclick={() => onDelete(row)}><Trash2 class="h-4 w-4" aria-hidden="true" />Delete</Button>
          {#if row.kind === "note" || reading}<Button onclick={() => (wanted = true)}>Edit {kind}</Button>{/if}
        </Sheet.Footer>
      {/if}
    {/if}
  </Sheet.Content>
</Sheet.Root>
