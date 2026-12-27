<script lang="ts">
  /**
   * Write or change one project file. It is saved under its stored name, so an existing name is
   * overwritten; a file that exists keeps its name. The contents arrive loaded: without them there is no editor.
   */
  import { createMutation, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import { DraftGuard, MoreOptions, SaveState } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { FormField } from "#lib/components/ui/form-field/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Sheet from "#lib/components/ui/sheet/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { focusInvalid } from "#lib/utils/first-focus.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { projectKeys, upsertFile, type FilePayload } from "#lib/api/projects.ts";
  import type { ProjectFile } from "#lib/api/types.ts";

  type Props = { slug: string; /** The file with its contents; null writes a new one. */ file: ProjectFile | null; onDone: () => void; onCancel: () => void; dirty?: boolean };
  let { slug, file, onDone, onCancel, dirty = $bindable(false) }: Props = $props();

  const qc = useQueryClient();
  // The sheet mounts one editor for each document, so the first values are the whole story.
  // svelte-ignore state_referenced_locally
  const start = { name: file?.stored_name ?? "", mime: file?.mime_type ?? "", description: file?.description ?? "", content: file?.content ?? "" };
  // svelte-ignore state_referenced_locally
  const encoding: "utf8" | "base64" = file?.content_encoding === "base64" ? "base64" : "utf8";
  let draft = $state({ ...start });
  const changed = $derived(JSON.stringify(draft) !== JSON.stringify(start));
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
  const empty = $derived(encoding !== "base64" && !draft.content);
  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (save.isPending) return;
    if (nameless || empty) {
      asked = true;
      void focusInvalid(event.currentTarget as HTMLFormElement);
      return;
    }
    save.mutate({ stored_name: draft.name.trim(), mime_type: draft.mime.trim() || null, description: draft.description.trim() || null, content: draft.content, encoding });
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
    <FormField id="file-content" label={encoding === "base64" ? "Content (Base64)" : "Content"} class="flex min-h-56 flex-1 flex-col gap-1.5 space-y-0" error={asked && empty ? "Write or paste the contents." : undefined}>
      {#snippet children(control)}<Textarea id="file-content" class="min-h-0 flex-1 resize-none font-mono text-body-sm" bind:value={draft.content} spellcheck={false} aria-invalid={refused === "content" || control.invalid} aria-describedby={refused === "content" ? "file-save-feedback" : control.describedBy} />{/snippet}
    </FormField>
  </fieldset>
  <Sheet.Footer>
    <div id="file-save-feedback" class={save.isError ? "basis-full" : "mr-auto"}><SaveState pending={save.isPending} error={save.error} {dirty} /></div>
    <Button variant="outline" type="button" disabled={save.isPending} onclick={onCancel}>Cancel</Button>
    <Button type="submit" aria-disabled={save.isPending || undefined}>{save.isPending ? "Saving…" : "Save file"}</Button>
  </Sheet.Footer>
</form>
