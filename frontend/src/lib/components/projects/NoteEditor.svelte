<script lang="ts">
  /** Write or change one project note: a title and its text, both required. */
  import { untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { createNote, fetchNotes, projectKeys, updateNote } from "#lib/api/projects.ts";
  import type { ProjectNote } from "#lib/api/types.ts";
  import DocumentFooter from "./DocumentFooter.svelte";
  import { sameText } from "./documents-model.ts";

  type Props = { slug: string; note: ProjectNote | null; onDone: () => void; onCancel: () => void; dirty?: boolean };
  let { slug, note, onDone, onCancel, dirty = $bindable(false) }: Props = $props();

  const qc = useQueryClient();
  const textOf = (from: ProjectNote | null) => ({ header: from?.header ?? "", body: from?.body ?? "" });
  // The note as the fields were filled. A save names its time, so it replaces nothing that was written since.
  // svelte-ignore state_referenced_locally
  let base = $state.raw(note);
  // svelte-ignore state_referenced_locally
  let draft = $state(textOf(note));
  const changed = $derived(!sameText(draft, textOf(base)));
  $effect(() => { dirty = changed; });

  const save = createMutation(() => ({
    meta: { inlineError: true },
    mutationFn: () => {
      const payload = { header: draft.header.trim(), body: draft.body.trim() };
      return base ? updateNote(slug, base.id, { ...payload, expected_updated_at: base.updated_at }) : createNote(slug, payload);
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

  function load(from: ProjectNote) { base = from; draft = textOf(from); }
  // A newer state replaces the text only while nothing is typed, or when it says the same.
  $effect(() => { const now = note; untrack(() => { if (now && now.updated_at !== base?.updated_at && (!changed || sameText(draft, textOf(now)))) load(now); }); });
  /** Somebody else saved first: their text replaces the draft, or the draft goes on from it. */
  async function settle(keep: boolean) {
    try {
      const { notes } = await qc.fetchQuery({ queryKey: projectKeys.notes(slug), queryFn: () => fetchNotes(slug), staleTime: 0 });
      const theirs = notes.find((entry) => entry.id === base?.id);
      if (!theirs) throw new Error("It was deleted.");
      if (keep) base = theirs;
      else load(theirs);
      save.reset();
    } catch (error) {
      toast.error("Could not load the note", { description: (error as Error).message });
    }
  }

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
  <DocumentFooter kind="note" pending={save.isPending} error={save.error} {dirty} {onCancel} onTheirs={() => void settle(false)} onMine={() => void settle(true)} />
</form>
