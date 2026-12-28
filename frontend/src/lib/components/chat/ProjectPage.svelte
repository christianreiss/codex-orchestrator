<script lang="ts">
  /** One project: its name, instructions, files, memories and conversations. */
  import Pencil from "@lucide/svelte/icons/pencil";
  import SquarePen from "@lucide/svelte/icons/square-pen";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import X from "@lucide/svelte/icons/x";
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { DraftGuard, IconAction, StateBlock } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { ApiError } from "#lib/api/client.ts";
  import { chatApi, chatKeys, type FileRef, type Memory } from "#lib/api/chat.ts";
  import { authStore } from "#lib/stores/auth.ts";
  import { formatBytes, formatDateTime } from "#lib/utils/format.ts";
  import { PRODUCT_NAME } from "#lib/product.ts";
  import FileMark from "./FileMark.svelte";
  import PaneHeader from "./PaneHeader.svelte";
  import { chatUi } from "./state.svelte.ts";

  let { id }: { id: string } = $props();
  const qc = useQueryClient();
  const may = $derived($authStore.can("chat.use"));
  const detail = createQuery(() => ({ queryKey: chatKeys.project(id), queryFn: () => chatApi.project(id), enabled: may, retry: false }));
  const conversations = createQuery(() => ({ queryKey: chatKeys.projectList(id), queryFn: () => chatApi.projectConversations(id), enabled: may }));
  const project = $derived(detail.data?.project);
  const missing = $derived(detail.error instanceof ApiError && detail.error.status === 404);
  const words = (cause: unknown) => (cause instanceof Error ? cause.message : "the server refused");
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: chatKeys.project(id) }), qc.invalidateQueries({ queryKey: chatKeys.projects })]);

  // Null: untouched, the stored value stands.
  let name = $state<string | null>(null);
  let instructions = $state<string | null>(null);
  const changed = $derived(!!project && ((name !== null && name.trim() !== project.name) || (instructions !== null && instructions !== project.instructions)));
  let saving = $state(false);
  let failure = $state<{ at: string; text: string } | null>(null);
  async function save(event: Event) {
    event.preventDefault();
    if (!project || !changed) return;
    if (name !== null && !name.trim()) { failure = { at: "form", text: "A project needs a name." }; return; }
    saving = true;
    failure = null;
    try {
      await chatApi.updateProject(id, { ...(name === null ? {} : { name: name.trim() }), ...(instructions === null ? {} : { instructions }) });
      await refresh();
      name = instructions = null;
    } catch (cause) {
      failure = { at: "form", text: `Not saved: ${words(cause)}` };
    } finally {
      saving = false;
    }
  }

  let picker = $state<HTMLInputElement>();
  let uploading = $state(0);
  let dragging = $state(false);
  async function upload(files: File[]) {
    failure = null;
    const refused: string[] = [];
    uploading += files.length;
    for (const file of files) {
      try { await chatApi.uploadProjectFile(id, file); }
      catch (cause) { refused.push(`${file.name}: ${words(cause)}`); }
      uploading--;
    }
    if (refused.length) failure = { at: "files", text: refused.join(" ") };
    await refresh();
  }
  async function removeFile(file: FileRef) {
    failure = null;
    try { await chatApi.deleteProjectFile(id, file.id); await refresh(); }
    catch (cause) { failure = { at: "files", text: `Not removed: ${words(cause)}` }; }
  }
  let removing = $state<FileRef | null>(null);
  let removeOpen = $state(false);

  let editing = $state<{ id: string; text: string } | null>(null);
  async function edit(event: Event) {
    event.preventDefault();
    const change = editing!;
    if (!change.text.trim()) return;
    failure = null;
    try { await chatApi.editMemory(change.id, change.text.trim()); await refresh(); editing = null; }
    catch (cause) { failure = { at: "memory", text: `Not saved: ${words(cause)}` }; }
  }
  let forgetting = $state<Memory | null>(null);
  let forgetOpen = $state(false);
  async function forget() {
    forgetOpen = false;
    failure = null;
    try { await chatApi.deleteMemory(forgetting!.id); await refresh(); }
    catch (cause) { failure = { at: "memory", text: `Not deleted: ${words(cause)}` }; }
  }

  let deleteOpen = $state(false);
  let deleting = $state(false);
  let deleteError = $state("");
  const goes = $derived.by(() => {
    const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    return `Its ${count(detail.data?.files.length ?? 0, "file", "files")} and ${count(detail.data?.memories.length ?? 0, "memory", "memories")} are deleted. Its ${count(project?.conversations ?? 0, "conversation", "conversations")} stay, without a project.`;
  });
  async function remove() {
    deleting = true;
    deleteError = "";
    try {
      await chatApi.deleteProject(id);
      deleteOpen = false;
      name = instructions = null;
      await goto(resolve("chat"));
      qc.removeQueries({ queryKey: chatKeys.project(id) });
      await qc.invalidateQueries({ queryKey: chatKeys.all });
    } catch (cause) {
      deleteError = words(cause);
    }
    deleting = false;
  }
  const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes("Files");
</script>

<svelte:head><title>{project?.name ?? "Project"} · {PRODUCT_NAME}</title></svelte:head>

<!-- svelte-ignore a11y_no_static_element_interactions -- dropping files is a shortcut; the Upload button does the same -->
<div class="relative flex h-full min-h-0 min-w-0 flex-col"
  ondragover={(event) => { if (project && hasFiles(event)) { event.preventDefault(); dragging = true; } }}
  ondragleave={(event) => { if (!(event.currentTarget as Node).contains(event.relatedTarget as Node | null)) dragging = false; }}
  ondrop={(event) => { if (!project || !hasFiles(event)) return; event.preventDefault(); dragging = false; void upload(Array.from(event.dataTransfer!.files)); }}>
  <PaneHeader title={project?.name ?? "Project"}>
    {#snippet actions()}
      {#if project}<Button href={`${resolve("chat")}?project=${id}`} size="sm" class="pointer-coarse:min-h-11" onclick={() => (chatUi.list = false)}><SquarePen class="h-4 w-4" aria-hidden="true" />New chat</Button>{/if}
    {/snippet}
  </PaneHeader>
  <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
    <div class="mx-auto w-full max-w-[calc(75ch+2rem)] space-y-8 px-4 pb-8 pt-2">
      {#if !may}
        <StateBlock state="denied" capability="chat.use" />
      {:else if missing}
        <StateBlock state="empty" message="This project does not exist" description="It may have been deleted.">
          {#snippet action()}<Button variant="outline" href={resolve("chat")}>New chat</Button>{/snippet}
        </StateBlock>
      {:else if detail.isError && !detail.data}
        <StateBlock state="error" message="Could not load this project" cause={detail.error} onRetry={() => void detail.refetch()} />
      {:else if !detail.data || !project}
        <StateBlock state="loading" message="Loading the project" rows={5} tail={false} />
      {:else}
        <form class="space-y-3" onsubmit={save} novalidate>
          <div class="space-y-1.5">
            <label class="block text-body font-medium" for="project-name">Name</label>
            <Input id="project-name" maxlength={200} value={name ?? project.name} oninput={(event: Event) => (name = (event.currentTarget as HTMLInputElement).value)} />
          </div>
          <div class="space-y-1.5">
            <label class="block text-body font-medium" for="project-instructions">Instructions</label>
            <Textarea id="project-instructions" rows={5} maxlength={20_000} class="[field-sizing:content] max-h-96" placeholder="What every answer in this project should know" value={instructions ?? project.instructions} oninput={(event: Event) => (instructions = (event.currentTarget as HTMLTextAreaElement).value)} />
          </div>
          <div class="flex items-center justify-end gap-3">
            {#if failure?.at === "form"}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
            <Button type="submit" variant="outline" disabled={saving || !changed}>Save changes</Button>
          </div>
        </form>

        <section class="space-y-2" aria-labelledby="project-files">
          <div class="flex items-center justify-between gap-3">
            <h2 id="project-files" class="text-h2">Files</h2>
            <Button variant="outline" size="sm" class="pointer-coarse:min-h-11" onclick={() => picker?.click()}>Upload</Button>
            <input bind:this={picker} type="file" multiple class="hidden" data-testid="project-files" onchange={(event) => { void upload(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
          </div>
          {#if uploading}<p class="text-body-sm text-muted-foreground" role="status">Uploading {uploading}…</p>{/if}
          {#if failure?.at === "files"}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
          {#if detail.data.files.length}
            <ul class="divide-y">
              {#each detail.data.files as file (file.id)}
                <li class="flex min-h-11 items-center gap-2">
                  <span class="shrink-0 text-muted-foreground"><FileMark kind={file.kind} /></span>
                  <button type="button" class="link min-h-6 min-w-0 truncate text-left text-body pointer-coarse:min-h-11" onclick={() => (chatUi.preview = file)}>{file.name}</button>
                  <span class="ml-auto shrink-0 text-caption text-muted-foreground">{formatBytes(file.size_bytes)}</span>
                  <IconAction label={`Remove ${file.name}`} size="sm" onclick={() => { removing = file; removeOpen = true; }}><X aria-hidden="true" /></IconAction>
                </li>
              {/each}
            </ul>
          {:else if !uploading}
            <p class="text-body-sm text-muted-foreground">No files. Upload or drop what every chat here should read.</p>
          {/if}
        </section>

        <section class="space-y-2" aria-labelledby="project-memory">
          <h2 id="project-memory" class="text-h2">What the chat remembers here</h2>
          {#if failure?.at === "memory"}<p class="text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}
          {#if detail.data.memories.length}
            <ul class="divide-y">
              {#each detail.data.memories as entry (entry.id)}
                <li class="py-1.5">
                  {#if editing?.id === entry.id}
                    <form onsubmit={edit} class="space-y-2" novalidate>
                      <Textarea aria-label="Memory" bind:value={editing.text} rows={2} {@attach (node: HTMLElement) => node.focus()} />
                      <div class="flex justify-end gap-2"><Button type="button" variant="ghost" size="sm" onclick={() => (editing = null)}>Cancel</Button><Button type="submit" variant="outline" size="sm" disabled={!editing.text.trim()}>Save</Button></div>
                    </form>
                  {:else}
                    <div class="flex items-start gap-2">
                      <p class="min-w-0 flex-1 py-1.5 text-body [overflow-wrap:anywhere]">{entry.text}</p>
                      <IconAction label="Edit memory" size="sm" onclick={() => (editing = { id: entry.id, text: entry.text })}><Pencil aria-hidden="true" /></IconAction>
                      <IconAction label="Delete memory" size="sm" onclick={() => { forgetting = entry; forgetOpen = true; }}><Trash2 aria-hidden="true" /></IconAction>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {:else}
            <p class="text-body-sm text-muted-foreground">Nothing yet.</p>
          {/if}
        </section>

        <section class="space-y-2" aria-labelledby="project-chats">
          <h2 id="project-chats" class="text-h2">Conversations</h2>
          {#if conversations.isError && !conversations.data}
            <StateBlock state="error" message="Could not load conversations" cause={conversations.error} onRetry={() => void conversations.refetch()} />
          {:else if conversations.data?.conversations.length}
            <ul class="divide-y">
              {#each conversations.data.conversations as conversation (conversation.id)}
                <li><a class="flex min-h-11 items-center justify-between gap-3 rounded-md text-body outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring" href={resolve(`chat/${conversation.id}`)}><span class="min-w-0 truncate">{conversation.title || "New chat"}</span><span class="shrink-0 text-caption text-muted-foreground">{formatDateTime(conversation.updated_at, { zone: false })}</span></a></li>
              {/each}
            </ul>
            {#if conversations.data.next_cursor != null}<p class="text-body-sm text-muted-foreground">The newest {conversations.data.conversations.length} are shown. The search finds the others.</p>{/if}
          {:else if conversations.data}
            <p class="text-body-sm text-muted-foreground">None yet.</p>
          {/if}
        </section>

        <div class="border-t pt-4"><Button variant="outline" class="text-destructive" onclick={() => { deleteError = ""; deleteOpen = true; }}>Delete project…</Button></div>
      {/if}
    </div>
  </div>
  {#if dragging}
    <div class="pointer-events-none absolute inset-2 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-background/90 text-h3">Drop files to add them to the project</div>
  {/if}
</div>

<DraftGuard dirty={changed} />
<ConfirmDialog bind:open={removeOpen} title="Remove this file?" description={removing ? `“${removing.name}” is deleted from the project.` : ""} confirmLabel="Remove file" destructive onConfirm={async () => { removeOpen = false; await removeFile(removing!); }} />
<ConfirmDialog bind:open={forgetOpen} title="Delete this memory?" description={forgetting ? `“${forgetting.text}”` : ""} confirmLabel="Delete memory" destructive onConfirm={forget} />
<ConfirmDialog bind:open={deleteOpen} title="Delete project?" description={project ? `“${project.name}”. ${goes} This cannot be undone.` : ""} confirmLabel="Delete project" destructive busy={deleting} error={deleteError} onConfirm={remove} />
