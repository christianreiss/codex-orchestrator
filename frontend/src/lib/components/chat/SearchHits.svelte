<script lang="ts">
  /** What the search finds in the messages, below the titles. */
  import { createQuery, keepPreviousData } from "@tanstack/svelte-query";
  import { resolve } from "$app/paths";
  import { chatApi, chatKeys } from "#lib/api/chat.ts";
  import { markWords } from "#lib/chat/excerpt.ts";
  import { formatDateTime } from "#lib/utils/format.ts";
  import { chatUi } from "./state.svelte.ts";

  let { search }: { search: string } = $props();
  let query = $state("");
  $effect(() => {
    const next = search.trim();
    const timer = setTimeout(() => (query = next.length >= 2 ? next.slice(0, 300) : ""), next.length >= 2 ? 350 : 0);
    return () => clearTimeout(timer);
  });
  const hits = createQuery(() => ({ queryKey: chatKeys.search(query), queryFn: () => chatApi.search(query), enabled: !!query, placeholderData: keepPreviousData }));
  const day = (iso: string) => formatDateTime(iso, { zone: false });
</script>

{#if query}
  <section aria-labelledby="chat-hits" class="pt-2">
    <h2 class="px-2.5 pb-1 text-caption text-muted-foreground" id="chat-hits">In messages</h2>
    {#if hits.isError}
      <p class="px-2.5 text-body-sm text-destructive" role="alert">Could not search the messages. <button type="button" class="link" onclick={() => void hits.refetch()}>Retry</button></p>
    {:else if !hits.data}
      <p class="px-2.5 text-body-sm text-muted-foreground" role="status">Searching…</p>
    {:else}
      <p class="sr-only" role="status">{hits.data.results.length} found in messages</p>
      {#if !hits.data.results.length}<p class="px-2.5 text-body-sm text-muted-foreground">No message holds these words.</p>{/if}
      <ul class="space-y-px">
        {#each hits.data.results as hit (hit.conversation_id)}
          <li>
            <a class="block rounded-md px-2.5 py-1.5 outline-hidden hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring" href={`${resolve(`chat/${hit.conversation_id}`)}?message=${hit.message_id}`} onclick={() => (chatUi.list = false)}>
              <span class="block truncate text-body">{hit.title || "New chat"}</span>
              <span class="line-clamp-2 text-body-sm text-muted-foreground [overflow-wrap:anywhere]">{#each markWords(hit.excerpt, query) as piece, i (i)}{#if piece.hit}<mark class="rounded-sm bg-accent font-medium text-accent-foreground">{piece.text}</mark>{:else}{piece.text}{/if}{/each}</span>
              <span class="block text-caption text-muted-foreground">{day(hit.created_at)}</span>
            </a>
          </li>
        {/each}
      </ul>
      {#if !hits.data.complete}<p class="px-2.5 pt-1 text-body-sm text-muted-foreground">Only the newest conversations were searched; there may be more.</p>{/if}
    {/if}
  </section>
{/if}
