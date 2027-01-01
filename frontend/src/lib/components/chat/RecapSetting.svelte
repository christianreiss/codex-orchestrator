<script lang="ts">
  /** What the chat noted of each conversation for the later ones: the switch, and the notes to look through and delete. */
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import { createInfiniteQuery, useQueryClient } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { IconAction } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import ConfirmDialog from "#lib/components/ui/confirm-dialog.svelte";
  import { Switch } from "#lib/components/ui/switch/index.ts";
  import { chatApi, chatKeys, type Recap } from "#lib/api/chat.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { chatUi } from "./state.svelte.ts";

  type Props = {
    enabled: boolean;
    /** The switch above it: without memory there are no notes either. */
    memory: boolean;
    busy: boolean;
    failure: string;
    onswitch: (next: boolean) => void;
  };
  let { enabled, memory, busy, failure, onswitch }: Props = $props();

  const qc = useQueryClient();
  const list = createInfiniteQuery(() => ({
    queryKey: chatKeys.recaps, queryFn: ({ pageParam }: { pageParam: number }) => chatApi.recaps(pageParam),
    initialPageParam: 0, getNextPageParam: (last: { next_cursor: number | null }) => last.next_cursor ?? undefined, enabled: chatUi.memory,
  }));
  const recaps = $derived(list.data?.pages.flatMap((page) => page.recaps) ?? []);
  let deleting = $state<Recap | null>(null);
  let asking = $state(false);
  let problem = $state("");
  async function remove() {
    asking = false;
    problem = "";
    try {
      await chatApi.deleteRecap(deleting!.conversation_id);
      await qc.invalidateQueries({ queryKey: chatKeys.recaps });
    } catch (cause) {
      problem = `Not deleted: ${cause instanceof Error ? cause.message : "the server refused"}`;
    }
  }
</script>

<section class="mt-6 space-y-2" aria-labelledby="chat-recaps-title">
  <div class="flex items-center justify-between gap-3">
    <h3 id="chat-recaps-title" class="text-h2">From your other chats</h3>
    <Switch aria-label="Use notes from other chats" checked={enabled && memory} disabled={busy || !memory} onCheckedChange={(next) => onswitch(Boolean(next))} />
  </div>
  <p class="text-body-sm text-muted-foreground">An hour after the last message the chat notes what you told it, and later chats know of it. What you say in a project stays there.</p>
  {#if failure || problem}<p class="text-body-sm text-destructive" role="alert">{failure || problem}</p>{/if}
  {#if list.isError}
    <p class="text-body-sm text-destructive" role="alert">Could not load the notes. <button type="button" class="link" onclick={() => void list.refetch()}>Retry</button></p>
  {:else if !list.data}
    <p class="text-body-sm text-muted-foreground" role="status">Loading the notes…</p>
  {:else if recaps.length}
    <ul class="divide-y">
      {#each recaps as recap (recap.conversation_id)}
        <li class="flex items-start gap-2 py-2">
          <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <p class="text-body">{recap.gist}</p>
            {#if recap.points.length}
              <ul class="mt-1 list-disc space-y-0.5 pl-4 text-body-sm text-muted-foreground">{#each recap.points as point, i (i)}<li>{point}</li>{/each}</ul>
            {/if}
            <p class="mt-1 text-body-sm text-muted-foreground"><a class="link" href={resolve(`chat/${recap.conversation_id}`)} onclick={() => (chatUi.memory = false)}>{recap.title || "New chat"}</a> · {formatDateTime(recap.updated_at, { zone: false })}</p>
          </div>
          <IconAction label="Delete note" size="sm" onclick={() => { deleting = recap; asking = true; }}><Trash2 aria-hidden="true" /></IconAction>
        </li>
      {/each}
    </ul>
    {#if list.hasNextPage}<Button variant="outline" size="sm" class="pointer-coarse:min-h-11" disabled={list.isFetchingNextPage} onclick={() => void list.fetchNextPage()}>Show more</Button>{/if}
  {:else}
    <p class="text-body-sm text-muted-foreground">Nothing yet.</p>
  {/if}
</section>

<ConfirmDialog bind:open={asking} title="Delete this note?" description={deleting ? `“${deleting.gist}” Later chats no longer know of it. The conversation stays.` : ""} confirmLabel="Delete note" destructive onConfirm={remove} />
