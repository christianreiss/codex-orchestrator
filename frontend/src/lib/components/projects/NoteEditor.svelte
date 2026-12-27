<script lang="ts">
  /** Write or change one project note: a title and its text, both required. */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard, SaveState } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { createNote, fetchNotes, projectKeys, updateNote } from "#lib/api/projects.ts";
  import type { ProjectNote } from "#lib/api/types.ts";

  type Props = { slug: string; note: ProjectNote | null; onDone: () => void; onCancel: () => void; dirty?: boolean };
  let { slug, note, onDone, onCancel, dirty = $bindable(false) }: Props = $props();

  const qc = useQueryClient();
  // The sheet mounts one editor for each document, so the first values are the whole story.
  // svelte-ignore state_referenced_locally
  const start = { header: note?.header ?? "", body: note?.body ?? "" };
  let draft = $state({ ...start });
  const changed = $derived(JSON.stringify(draft) !== JSON.stringify(start));
  $effect(() => { dirty = changed; });

  const save = createMutation(() => ({
    meta: { inlineError: true },
    mutationFn: () => {
      const payload = { header: draft.header.trim(), body: draft.body.trim() };
      return note ? updateNote(slug, note.id, payload) : createNote(slug, payload);
    },
    onSuccess: ({ note: saved }) => {
      dirty = false;
      toast.success(note ? "Note updated" : "Note saved");
      qc.setQueryData<Awaited<ReturnType<typeof fetchNotes>>>(projectKeys.notes(slug), (list) => list && saved && { ...list, notes: list.notes.map((entry) => (entry.id === saved.id ? saved : entry)) });
      onDone();
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: projectKeys.notes(slug) });
      void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
    },
  }));
  /** Sent with something missing. */
  let asked = $state(false);
  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (save.isPending) return;
    if (draft.header.trim() && draft.body.trim()) return save.mutate();
    asked = true;
    void focusInvalid(event.currentTarget as HTMLFormElement);
  }
</script>

<DraftGuard {dirty} preserveOnSamePath />
<form class="flex min-h-0 flex-1 flex-col gap-4" onsubmit={submit} novalidate>
  <fieldset disabled={save.isPending} class="contents">
    <FormField id="note-header" label="Title" error={asked && !draft.header.trim() ? "Give the note a title." : undefined}>
      {#snippet children({ describedBy, invalid })}<Input id="note-header" bind:value={draft.header} autocomplete="off" aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
    </FormField>
    <FormField id="note-body" label="Text" class="flex min-h-56 flex-1 flex-col gap-1.5 space-y-0" error={asked && !draft.body.trim() ? "Write the note." : undefined}>
      {#snippet children({ describedBy, invalid })}<Textarea id="note-body" class="min-h-0 flex-1 resize-none" bind:value={draft.body} aria-describedby={describedBy} aria-invalid={invalid} />{/snippet}
    </FormField>
  </fieldset>
  <Sheet.Footer>
    <div class={save.isError ? "basis-full" : "mr-auto"}><SaveState pending={save.isPending} error={save.error} {dirty} /></div>
    <Button variant="outline" type="button" disabled={save.isPending} onclick={onCancel}>Cancel</Button>
    <Button type="submit" aria-disabled={save.isPending || undefined}>{save.isPending ? "Saving…" : "Save note"}</Button>
  </Sheet.Footer>
</form>
