<script lang="ts">
  /** Keeps a version of a document as a file of the conversation's project. */
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { chatApi, chatKeys, takenBy, type Kept } from "#lib/api/chat.ts";

  let { conversation, id, version }: { conversation: string; id: string; version: number } = $props();
  const qc = useQueryClient();
  // The conversation beside it loads this; here it is only read.
  const detail = createQuery(() => ({ queryKey: chatKeys.conversation(conversation), queryFn: () => chatApi.get(conversation), enabled: false }));
  const inside = $derived(detail.data?.conversation.project_id);
  const projects = createQuery(() => ({ queryKey: chatKeys.projects, queryFn: chatApi.projects, enabled: !!inside }));
  const project = $derived(projects.data?.projects.find((p) => p.id === inside));

  const at = $derived(`${id}:${version}`);
  let done = $state<{ at: string; kept: Kept } | null>(null);
  let failure = $state<{ at: string; text: string } | null>(null);
  let taken = $state<{ id: string; name: string } | null>(null);
  let busy = $state(false);
  async function save(replaces?: string) {
    const now = at;
    busy = true;
    failure = taken = null;
    try {
      done = { at: now, kept: await chatApi.keepDocument(id, version, replaces) };
      void qc.invalidateQueries({ queryKey: chatKeys.project(done.kept.project_id) });
    } catch (cause) {
      taken = takenBy(cause);
      if (!taken) failure = { at: now, text: `Not saved: ${cause instanceof Error ? cause.message : "the server refused"}` };
    }
    busy = false;
  }
</script>

{#if done?.at === at}
  <p class="min-w-0 text-body-sm text-muted-foreground [overflow-wrap:anywhere]" role="status">{done.kept.name} is in <a class="link" href={resolve(`chat/project/${done.kept.project_id}`)}>{done.kept.project}</a></p>
{:else if project?.writable}
  <Button variant="outline" size="sm" class="pointer-coarse:min-h-11" disabled={busy} onclick={() => void save()}>Save to project</Button>
{/if}
{#if failure?.at === at}<p class="w-full text-body-sm text-destructive" role="alert">{failure.text}</p>{/if}

<ConfirmDialog bind:open={() => !!taken, (next) => { if (!next) taken = null; }} title="Replace the file in the project?"
  description={taken ? `“${taken.name}” is in “${project?.name}” already.` : ""} confirmLabel="Replace file" destructive onConfirm={() => save(taken!.id)} />
