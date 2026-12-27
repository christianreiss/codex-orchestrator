<script lang="ts">
  /**
   * Write or change one project file. It is saved under its stored name, so an existing name is
   * overwritten; a file that exists keeps its name. The contents arrive loaded: without them there is no editor.
   */
  import { untrack } from "svelte";
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard, MoreOptions } from "#lib/components/page/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { fetchFile, projectKeys, upsertFile, type FilePayload } from "#lib/api/projects.ts";
  import type { ProjectFile } from "#lib/api/types.ts";
  import DocumentFooter from "./DocumentFooter.svelte";
  import { sameText } from "./documents-model.ts";

  type Props = { slug: string; /** The file with its contents; null writes a new one. */ file: ProjectFile | null; onDone: () => void; onCancel: () => void; onDelete?: () => void; dirty?: boolean };
  let { slug, file, onDone, onCancel, onDelete, dirty = $bindable(false) }: Props = $props();

  const qc = useQueryClient();
  const fieldsOf = (from: ProjectFile | null) => ({ name: from?.stored_name ?? "", mime: from?.mime_type ?? "", description: from?.description ?? "", content: from?.content ?? "", encoding: from?.content_encoding === "base64" ? ("base64" as const) : ("utf8" as const) });
  // The file as the fields were filled. A save names its contents, so it replaces nothing that was written since.
  // svelte-ignore state_referenced_locally
  let base = $state.raw(file);
  // svelte-ignore state_referenced_locally
  let draft = $state(fieldsOf(file));
  const changed = $derived(!sameText(draft, fieldsOf(base)));
  $effect(() => { dirty = changed; });

  const save = createMutation(() => ({
    meta: { inlineError: true },
    mutationFn: (payload: FilePayload) => upsertFile(slug, payload),
    onSuccess: ({ file: saved }) => {
      dirty = false;
      toast.success("File saved");
      if (typeof saved?.content === "string") qc.setQueryData([...projectKeys.files(slug), saved.id], saved);
      void qc.invalidateQueries({ queryKey: projectKeys.files(slug) });
      void qc.invalidateQueries({ queryKey: projectKeys.detail(slug) });
      onDone();
    },
  }));

  function load(from: ProjectFile) { base = from; draft = fieldsOf(from); }
  // A newer state replaces the fields only while nothing is typed, or when it says the same.
  $effect(() => { const now = file; untrack(() => { if (now && now.updated_at !== base?.updated_at && (!changed || sameText(draft, fieldsOf(now)))) load(now); }); });
  /** Somebody else saved first: their contents replace the draft, or the draft goes on from them. */
  async function settle(id: number, keep: boolean) {
    try {
      const theirs = await qc.fetchQuery({ queryKey: [...projectKeys.files(slug), id], queryFn: () => fetchFile(slug, id).then((answer) => answer.file), staleTime: 0, gcTime: 0 });
      if (keep) base = theirs;
      else load(theirs);
      save.reset();
    } catch (error) {
      toast.error("Could not load the file", { description: (error as Error).message });
    }
  }

  /** The field the server refused, until its value changes. */
  const refused = $derived.by(() => {
    const { error, variables } = save;
    if (!(error instanceof ApiError) || error.status !== 422 || !variables || !error.body || typeof error.body !== "object" || !("param" in error.body)) return null;
    if (error.body.param === "content" && draft.content === variables.content) return "content";
    if (error.body.param === "stored_name" && !file && draft.name.trim() === variables.stored_name) return "stored_name";
    return null;
  });
  /** Sent with something missing. */
  let asked = $state(false);
  const nameless = $derived(!draft.name.trim());
  const empty = $derived(draft.encoding !== "base64" && !draft.content);
  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (save.isPending) return;
    if (nameless || empty) {
      asked = true;
      void focusInvalid(event.currentTarget as HTMLFormElement);
      return;
    }
    save.mutate({ stored_name: draft.name.trim(), mime_type: draft.mime.trim() || null, description: draft.description.trim() || null, content: draft.content, encoding: draft.encoding, ...(base?.content_sha256 && { expected_sha256: base.content_sha256 }) });
  }
</script>

<DraftGuard {dirty} preserveOnSamePath />
<form class="flex min-h-0 flex-1 flex-col gap-4" onsubmit={submit} novalidate>
  <fieldset disabled={save.isPending} class="contents">
    {#if !file}
      <FormField id="file-name" label="Stored name" hint="An existing name is overwritten." error={asked && nameless ? "Give the file a name." : undefined}>
        {#snippet children(control)}<Input id="file-name" bind:value={draft.name} placeholder="docs/spec.md" autocomplete="off" aria-invalid={refused === "stored_name" || control.invalid} aria-describedby={refused === "stored_name" ? "file-save-feedback" : control.describedBy} />{/snippet}
      </FormField>
    {/if}
    <MoreOptions label="Description and type" summary={[draft.description, draft.mime].filter(Boolean).join(" · ") || undefined}>
      <FormField id="file-desc" label="Description"><Input id="file-desc" bind:value={draft.description} autocomplete="off" /></FormField>
      <FormField id="file-mime" label="MIME type"><Input id="file-mime" bind:value={draft.mime} placeholder="text/markdown" autocomplete="off" /></FormField>
    </MoreOptions>
    <FormField id="file-content" label={draft.encoding === "base64" ? "Content (Base64)" : "Content"} class="flex min-h-56 flex-1 flex-col gap-1.5 space-y-0" error={asked && empty ? "Write or paste the contents." : undefined}>
      {#snippet children(control)}<Textarea id="file-content" class="min-h-0 flex-1 resize-none font-mono text-body-sm" bind:value={draft.content} spellcheck={false} aria-invalid={refused === "content" || control.invalid} aria-describedby={refused === "content" ? "file-save-feedback" : control.describedBy} />{/snippet}
    </FormField>
  </fieldset>
  <DocumentFooter kind="file" pending={save.isPending} error={save.error} {dirty} {onCancel} {onDelete} onTheirs={() => base && void settle(base.id, false)} onMine={() => base && void settle(base.id, true)} />
</form>
