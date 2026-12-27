<script lang="ts">
  /** Who changed a memory and when. The newest replaced texts of a fleet-wide memory can be brought back. */
  import { createMutation, createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { toast } from "svelte-sonner";
  import Info from "@lucide/svelte/icons/info";
  import { ApiError } from "#lib/api/client.ts";
  import { memoriesApi, memoriesKeys, type MemoryActivity, type MemoryRecord } from "#lib/api/memories.ts";
  import { listUsers, USERS_QUERY_KEY } from "#lib/api/users.ts";
  import EngineMark from "#lib/components/engines/EngineMark.svelte";
  import { StateBlock, Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { InfoTip } from "#lib/components/ui/tooltip/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { authStore } from "#lib/stores/auth.ts";

  let { memory }: { memory: MemoryRecord } = $props();
  const qc = useQueryClient();

  /** The pages already seen, newest first; the last one is on screen. */
  let cursors = $state<Array<string | null>>([null]);
  const cursor = $derived(cursors.at(-1) ?? null);
  const history = createQuery(() => ({ queryKey: memoriesKeys.audit(memory.node_id, cursor), queryFn: () => memoriesApi.audit(memory.node_id, 50, cursor) }));
  /** The history knows operators by number; whoever may see the people reads their names. */
  const people = createQuery(() => ({ queryKey: USERS_QUERY_KEY, queryFn: listUsers, enabled: $authStore.can("users.read") && !!history.data?.activities.some((item) => item.admin_id) }));

  const WORDS: Record<string, string> = {
    create: "Created", created: "Created", store: "Saved", write: "Text replaced", append: "Text added",
    update: "Edited", updated: "Edited", unchanged: "Saved without a change", restore: "Earlier text restored", delete: "Deleted",
  };
  const what = (item: MemoryActivity) => (item.details?.["revision"] === 1 ? "Created" : WORDS[item.action.split(/[._]/).at(-1) ?? ""] ?? item.action.replace(/[._]/g, " "));
  const operator = (id: number) => people.data?.find((person) => person.id === id)?.username ?? `Operator #${id}`;
  const who = (item: MemoryActivity) => (item.source_engine ? engineLabel(item.source_engine) : item.admin_id ? operator(item.admin_id) : item.actor_type === "host" ? "A host" : "The server");
  const facts = (item: MemoryActivity) => [
    who(item),
    typeof item.details?.["revision"] === "number" ? `revision ${item.details["revision"]}` : "",
    item.delta_length ? `${item.delta_length > 0 ? "+" : "−"}${Math.abs(item.delta_length).toLocaleString()} characters` : "",
  ].filter(Boolean).join(" · ");

  // Undoing writes the kept text back over what was on screen when it was asked for (its ETag), so a later write is never lost.
  const undoable = (item: MemoryActivity) => memory.capabilities.update && item.source === "shared_revision" && item.details?.["restorable"] === true && typeof item.details["revision"] === "number";
  let revision = $state<number | null>(null);
  let etag = "";
  let asking = $state(false);
  function ask(item: MemoryActivity) {
    restore.reset();
    revision = item.details!["revision"] as number;
    etag = memory.etag;
    asking = true;
  }
  const restore = createMutation(() => ({
    mutationFn: () => memoriesApi.restoreShared(memory.record_id, revision!, etag),
    onSuccess: () => {
      toast.success(`The text from before revision ${revision} is back`);
      asking = false;
      void qc.invalidateQueries({ queryKey: memoriesKeys.all });
    },
    // The history behind the question then shows the change that got in the way.
    onError: () => void qc.invalidateQueries({ queryKey: memoriesKeys.all }),
  }));
  const failure = $derived(
    restore.error instanceof ApiError && restore.error.code === "memory_conflict" ? "The memory changed while this question was open. Cancel, look at the new text, then try again." : restore.error?.message ?? null,
  );
</script>

{#if history.isLoading}
  <StateBlock state="loading" message="Loading the history" rows={4} />
{:else if history.isError}
  <StateBlock state="error" cause={history.error} message={`Could not load the history: ${history.error.message}`} onRetry={() => void history.refetch()} />
{:else if history.data}
  {#if history.data.activities.length === 0}
    <StateBlock state="empty" message="No history kept for this memory" />
  {:else}
    <ol class="divide-y">
      {#each history.data.activities as item (item.id)}
        <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
          <div class="min-w-0 flex-1 basis-48">
            <p class="font-medium">{what(item)}</p>
            <p class="flex items-center gap-1.5 text-body-sm text-muted-foreground">{#if item.source_engine}<EngineMark engine={item.source_engine} class="h-3.5 w-3.5" />{/if}{facts(item)}</p>
          </div>
          {#if undoable(item)}<Button size="sm" variant="outline" onclick={() => ask(item)}>Undo this change</Button>{/if}
          <Timestamp value={item.created_at} fallback="—" class="shrink-0 text-body-sm text-muted-foreground" />
        </li>
      {/each}
    </ol>
  {/if}
  <div class="mt-3 flex items-center gap-2 text-body-sm text-muted-foreground">
    <InfoTip label="What is kept" side="top" class="inline-flex min-h-7 items-center gap-1.5">What is kept <Info class="h-3.5 w-3.5" aria-hidden="true" />{#snippet content()}<p class="text-body-sm">The replaced text stays for the newest five changes of a fleet-wide memory. This list is cleaned up with the logs, so it is no complete record.</p>{/snippet}</InfoTip>
    {#if cursors.length > 1 || history.data.next_cursor}
      <span class="ml-auto flex gap-2">
        <Button size="sm" variant="outline" disabled={cursors.length === 1} onclick={() => (cursors = cursors.slice(0, -1))}>Newer</Button>
        <Button size="sm" variant="outline" disabled={!history.data.next_cursor} onclick={() => (cursors = [...cursors, history.data!.next_cursor!])}>Older</Button>
      </span>
    {/if}
  </div>
{/if}

<ConfirmDialog
  bind:open={asking}
  title={`Restore ${memory.id}?`}
  description={`It gets the text from before revision ${revision ?? ""} back, as a new revision. That can be undone the same way.`}
  confirmLabel="Restore text"
  busy={restore.isPending}
  error={failure}
  onConfirm={() => restore.mutate()}
/>
