<script lang="ts">
  /** What happened to a card, newest first; older pages on demand. */
  import { untrack } from "svelte";
  import { Timestamp } from "#lib/components/page/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { fetchCardHistory, type BoardColumn, type CardDetail, type FeedEvent } from "#lib/api/board.ts";
  import { eventWords, withEarlier } from "./board-model.ts";

  type Props = { slug: string; card: CardDetail; columns: readonly BoardColumn[]; nameOf: (id: string) => string };
  let { slug, card, columns, nameOf }: Props = $props();

  /** What was on the page when older entries came, and those: the card's own page moves on without it. */
  let shown = $state.raw<FeedEvent[]>([]);
  /** Where the next page starts; undefined while only the card's own first page is shown. */
  let cursor = $state<string | null | undefined>(undefined);
  let busy = $state(false);
  let failed = $state(false);
  // By id: a refresh brings the same card as a new object, and must not drop the older pages.
  const cardId = $derived(card.id);
  $effect(() => {
    void cardId;
    untrack(() => { shown = []; cursor = undefined; failed = false; });
  });
  const events = $derived(withEarlier(card.history?.events ?? [], shown));
  const more = $derived(cursor === undefined ? (card.history?.next_cursor ?? null) : cursor);

  async function loadOlder() {
    if (!more || busy) return;
    busy = true;
    failed = false;
    const { id } = card;
    try {
      const next = (await fetchCardHistory(slug, id, more)).cards[0]?.history;
      if (card.id !== id) return;
      shown = [...events, ...(next?.events ?? [])];
      cursor = next?.next_cursor ?? null;
    } catch {
      failed = card.id === id;
    } finally {
      busy = false;
    }
  }
</script>

{#if events.length}
  <ol class="space-y-1.5 text-body-sm">
    {#each events as event (event.id)}
      <li class="flex min-w-0 gap-x-3"><span class="min-w-0 flex-1 break-words"><span class="font-medium">{nameOf(event.actor_id ?? "system")}</span> {eventWords(event, columns)}</span><Timestamp value={event.created_at} compact class="shrink-0 text-muted-foreground" /></li>
    {/each}
  </ol>
  {#if more}<Button size="sm" variant="ghost" class="-ml-2" disabled={busy} onclick={() => void loadOlder()}>{busy ? "Loading…" : "Load older"}</Button>{/if}
  {#if failed}<p role="alert" class="text-body-sm text-destructive">Could not load older entries. Try again.</p>{/if}
{:else}
  <p class="text-body-sm text-muted-foreground">Nothing recorded yet.</p>
{/if}
